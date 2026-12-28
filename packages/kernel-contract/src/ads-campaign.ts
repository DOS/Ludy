// SPDX-License-Identifier: AGPL-3.0-only
// The campaign plan of running ads (W1, issue #2295, plan docs/plan/ads-write.md section 10, ADR-0043): what a person or the AI coworker drafts, what
// local validation judges, and what an approver is shown and signs. The first slice is lean on purpose: one campaign, one ad set and one ad with up
// to three text variants; objectives Traffic, Engagement and Messenger; targeting by location, age range and gender with an optional list of
// interests; automatic placements only; a daily budget and an end date. Nothing here calls a platform: the plan is local until W2 launches it.
// Money is a decimal string in the account's currency, never a number.
import { z } from 'zod';
import { zAdsManageStateView } from './ads-manage.ts';
import { zAdsStylePromptProfile } from './ads-style-profile.ts';
import { zId, zLocalDate } from './schemas.ts';

// The objectives of the first slice (owner Q4): none needs a pixel, a customer list or a lead form.
export const ADS_OBJECTIVES = ['traffic', 'engagement', 'messenger'] as const;
export type AdsObjective = (typeof ADS_OBJECTIVES)[number];
export const ADS_GENDERS = ['all', 'male', 'female'] as const;
export const ADS_CALLS_TO_ACTION = ['learn_more', 'shop_now', 'sign_up', 'contact_us', 'send_message', 'no_button'] as const;
export type AdsCallToAction = (typeof ADS_CALLS_TO_ACTION)[number];

// The limits local validation enforces. The platform's own limits are checked again when a plan is launched (W2); [U] marks a number to confirm
// in Meta's console before W2 relies on it, so the soft ones only warn.
export const ADS_PLAN_LIMITS = {
  nameMax: 200,
  variantsMax: 3,
  // Above the soft numbers the platform truncates the text on some placements: a warning, not a refusal.
  headlineMax: 100,
  headlineSoft: 40,
  primaryTextMax: 2000,
  primaryTextSoft: 125,
  locationsMax: 25,
  interestsMax: 20,
  interestMax: 100,
  ageLowest: 18,
  ageHighest: 65,
  // The longest flight of the first slice, in days (start and end day included).
  daysMax: 90,
} as const;

export const AD_WRITABLE_PLATFORMS = ['sandbox_ads', 'meta_ads', 'google_ads', 'tiktok_ads', 'x_ads'] as const;
export type AdWritablePlatformId = (typeof AD_WRITABLE_PLATFORMS)[number];

const WRITE_TO_READ_PLATFORM: Readonly<Record<string, AdWritablePlatformId>> = {
  sandbox_ads: 'sandbox_ads',
  sandboxwrite_ads: 'sandbox_ads',
  meta_ads: 'meta_ads',
  metawrite_ads: 'meta_ads',
  google_ads: 'google_ads',
  googlewrite_ads: 'google_ads',
  tiktok_ads: 'tiktok_ads',
  tiktokwrite_ads: 'tiktok_ads',
  x_ads: 'x_ads',
  xwrite_ads: 'x_ads',
};

export const X_TCO_URL_LENGTH = 23;
// Two newline separators (between primaryText, headline, linkUrl) plus X's fixed 23-char t.co URL wrapper.
export const X_TWEET_LINK_RESERVE = X_TCO_URL_LENGTH + 2;
export const X_TWEET_MAX_LENGTH = 280;
export const X_AGE_BUCKET_FLOORS = [18, 21, 25, 35, 50] as const;
export const MAX_INT64_MICROS_STR = '9223372036854775807';

const META_AND_GOOGLE_CURRENCIES = ['VND', 'JPY', 'KRW', 'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'SGD', 'THB'] as const;
const TIKTOK_CURRENCIES = ['VND', 'JPY', 'KRW', 'IDR', 'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'SGD', 'THB', 'MYR', 'PHP', 'HKD', 'TWD'] as const;
const ZERO_DECIMAL_DEFAULT_CURRENCIES = ['VND', 'JPY', 'KRW'] as const;
const TIKTOK_ZERO_DECIMAL_CURRENCIES = ['VND', 'JPY', 'KRW', 'IDR'] as const;
const X_ZERO_DECIMAL_CURRENCIES = ['VND', 'JPY', 'KRW', 'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'KMF', 'PYG', 'RWF', 'UGX', 'VUV', 'XAF', 'XOF', 'XPF'] as const;
const NON_META_CALLS_TO_ACTION = ['learn_more', 'shop_now', 'sign_up', 'contact_us', 'no_button'] as const satisfies readonly AdsCallToAction[];
const TIKTOK_CALLS_TO_ACTION = ['learn_more', 'shop_now', 'sign_up', 'contact_us'] as const satisfies readonly AdsCallToAction[];

export interface AdPlatformCampaignRules {
  readonly platform: AdWritablePlatformId;
  readonly requiresFacebookPage: boolean;
  readonly requiresLinkUrlAlways: boolean;
  readonly supportsMedia: boolean;
  readonly supportsCallToAction: boolean;
  readonly requiresXAgeBucket: boolean;
  readonly microsMaxInt64: boolean;
  readonly objectives: readonly AdsObjective[];
  readonly defaultObjective: AdsObjective;
  readonly callsToAction: readonly AdsCallToAction[];
  readonly headlineSoft: number | null;
  readonly headlineHardMax: number | null;
  readonly primaryTextSoft: number | null;
  readonly primaryTextHardMax: number | null;
  readonly combinedTweetMax: number | null;
  readonly currencies: readonly string[] | null;
  readonly zeroDecimalCurrencies: readonly string[];
}

export const AD_PLATFORM_CAMPAIGN_RULES: Readonly<Record<AdWritablePlatformId, AdPlatformCampaignRules>> = {
  sandbox_ads: {
    platform: 'sandbox_ads',
    requiresFacebookPage: true,
    requiresLinkUrlAlways: false,
    supportsMedia: true,
    supportsCallToAction: true,
    requiresXAgeBucket: false,
    microsMaxInt64: false,
    objectives: ['traffic', 'engagement', 'messenger'],
    defaultObjective: 'traffic',
    callsToAction: ADS_CALLS_TO_ACTION,
    headlineSoft: ADS_PLAN_LIMITS.headlineSoft,
    headlineHardMax: null,
    primaryTextSoft: ADS_PLAN_LIMITS.primaryTextSoft,
    primaryTextHardMax: null,
    combinedTweetMax: null,
    currencies: null,
    zeroDecimalCurrencies: ZERO_DECIMAL_DEFAULT_CURRENCIES,
  },
  meta_ads: {
    platform: 'meta_ads',
    requiresFacebookPage: true,
    requiresLinkUrlAlways: false,
    supportsMedia: true,
    supportsCallToAction: true,
    requiresXAgeBucket: false,
    microsMaxInt64: false,
    objectives: ['traffic', 'engagement', 'messenger'],
    defaultObjective: 'traffic',
    callsToAction: ADS_CALLS_TO_ACTION,
    headlineSoft: ADS_PLAN_LIMITS.headlineSoft,
    headlineHardMax: null,
    primaryTextSoft: ADS_PLAN_LIMITS.primaryTextSoft,
    primaryTextHardMax: null,
    combinedTweetMax: null,
    currencies: META_AND_GOOGLE_CURRENCIES,
    zeroDecimalCurrencies: ZERO_DECIMAL_DEFAULT_CURRENCIES,
  },
  google_ads: {
    platform: 'google_ads',
    requiresFacebookPage: false,
    requiresLinkUrlAlways: true,
    supportsMedia: false,
    supportsCallToAction: false,
    requiresXAgeBucket: false,
    microsMaxInt64: true,
    objectives: ['traffic'],
    defaultObjective: 'traffic',
    callsToAction: NON_META_CALLS_TO_ACTION,
    headlineSoft: 30,
    headlineHardMax: null,
    primaryTextSoft: 90,
    primaryTextHardMax: null,
    combinedTweetMax: null,
    currencies: META_AND_GOOGLE_CURRENCIES,
    zeroDecimalCurrencies: ZERO_DECIMAL_DEFAULT_CURRENCIES,
  },
  tiktok_ads: {
    platform: 'tiktok_ads',
    requiresFacebookPage: false,
    requiresLinkUrlAlways: true,
    supportsMedia: true,
    supportsCallToAction: true,
    requiresXAgeBucket: false,
    microsMaxInt64: false,
    objectives: ['traffic'],
    defaultObjective: 'traffic',
    callsToAction: TIKTOK_CALLS_TO_ACTION,
    headlineSoft: null,
    headlineHardMax: 100,
    primaryTextSoft: null,
    primaryTextHardMax: 100,
    combinedTweetMax: null,
    currencies: TIKTOK_CURRENCIES,
    zeroDecimalCurrencies: TIKTOK_ZERO_DECIMAL_CURRENCIES,
  },
  x_ads: {
    platform: 'x_ads',
    requiresFacebookPage: false,
    requiresLinkUrlAlways: true,
    supportsMedia: false,
    supportsCallToAction: false,
    requiresXAgeBucket: true,
    microsMaxInt64: true,
    objectives: ['traffic', 'engagement'],
    defaultObjective: 'traffic',
    callsToAction: NON_META_CALLS_TO_ACTION,
    headlineSoft: null,
    headlineHardMax: null,
    primaryTextSoft: null,
    primaryTextHardMax: null,
    combinedTweetMax: X_TWEET_MAX_LENGTH,
    currencies: null,
    zeroDecimalCurrencies: X_ZERO_DECIMAL_CURRENCIES,
  },
};

export function normalizeAdCampaignProvider(provider?: string | null): AdWritablePlatformId {
  if (provider && Object.hasOwn(WRITE_TO_READ_PLATFORM, provider)) {
    return WRITE_TO_READ_PLATFORM[provider] as AdWritablePlatformId;
  }
  return 'sandbox_ads';
}

export function adProviderCampaignRules(provider?: string | null): AdPlatformCampaignRules {
  return AD_PLATFORM_CAMPAIGN_RULES[normalizeAdCampaignProvider(provider)];
}

export function adProviderRequiresFacebookPage(provider?: string | null): boolean {
  return adProviderCampaignRules(provider).requiresFacebookPage;
}

export function adProviderObjectives(provider?: string | null): readonly AdsObjective[] {
  return adProviderCampaignRules(provider).objectives;
}

export function adProviderCallsToAction(provider?: string | null): readonly AdsCallToAction[] {
  return adProviderCampaignRules(provider).callsToAction;
}

export function adProviderDefaultObjective(provider?: string | null): AdsObjective {
  return adProviderCampaignRules(provider).defaultObjective;
}

export const ADS_VND_DAILY_FLOOR = '25000';

export const ADS_POLICY_LINT_CODES = ['policy_prohibited_claim', 'policy_excessive_caps'] as const;
export type AdsPolicyLintCode = (typeof ADS_POLICY_LINT_CODES)[number];

const PRIVATE_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'] as const;

function isPrivateOrReservedIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIpv6(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const lower = bare.toLowerCase();
  // Reject unspecified, loopback, IPv4-mapped (::ffff:), and deprecated IPv4-compatible (::/96, e.g. ::7f00:1).
  if (lower.startsWith('::') || lower === '0:0:0:0:0:0:0:0' || lower === '0:0:0:0:0:0:0:1') return true;
  // Reject NAT64 (64:ff9b::/96), discard (100::/64), Teredo (2001::/32), documentation (2001:db8::/32), 6to4 (2002::/16).
  if (
    lower.startsWith('64:ff9b:') ||
    lower.startsWith('100::') ||
    lower.startsWith('2001::') ||
    lower.startsWith('2001:db8:') ||
    lower.startsWith('2002:')
  ) {
    return true;
  }
  // Reject ULA (fc00::/7), link-local (fe80::/10), and multicast (ff00::/8).
  if (/^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]|ff[0-9a-f]{2}):/i.test(lower)) return true;
  return false;
}

export function isSafeAdsHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > 2000) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.hostname === '' || parsed.username !== '' || parsed.password !== '') {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (host === '' || host === 'localhost') return false;
    if (PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
    if (host.startsWith('[') || host.includes(':')) {
      return !isPrivateOrReservedIpv6(host);
    }
    if (!host.includes('.')) return false;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
      return !isPrivateOrReservedIpv4(host);
    }
    return true;
  } catch {
    return false;
  }
}

const PROHIBITED_AD_CLAIM_PATTERNS: readonly RegExp[] = [
  /(?<![\p{L}\p{N}])(?:chữa\s*khỏi|khỏi\s*bệnh|chữa\s*dứt\s*điểm|trị\s*dứt\s*điểm|đặc\s*trị\s*dứt\s*điểm)(?:\s*(?:100%|hoàn\s*toàn|vĩnh\s*viễn))?(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:100%\s*cure|miracle\s*cure|guaranteed\s*cure|cure\s*cancer|cure\s*diabetes)(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:cam\s*kết\s*lãi|lãi\s*suất\s*100%|làm\s*giàu\s*nhanh|không\s*bao\s*giờ\s*thua\s*lỗ|thu\s*nhập\s*thụ\s*động\s*đảm\s*bảo)(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:guaranteed\s*(?:profit|returns?|roi|income)|get\s*rich\s*quick|zero\s*risk\s*guaranteed|100%\s*roi\s*guaranteed)(?![\p{L}\p{N}])/iu,
];

const SPAM_PUNCTUATION_PATTERN = /(?:!{3,}|\?{3,}|\${3,})/;

function hasExcessiveAllCapsWords(text: string): boolean {
  const words = text
    .split(/\s+/)
    .map((token) => token.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''))
    .filter((token) => [...token].length >= 2 && /^\p{L}+$/u.test(token));
  if (words.length < 3) return false;
  const allCapsWords = words.filter((w) => w === w.toUpperCase() && w !== w.toLowerCase());
  return allCapsWords.length >= 3 && allCapsWords.length / words.length >= 0.75;
}

export function lintAdsCopyPolicy(text: string): AdsPolicyLintCode[] {
  const hits: AdsPolicyLintCode[] = [];
  if (PROHIBITED_AD_CLAIM_PATTERNS.some((re) => re.test(text))) {
    hits.push('policy_prohibited_claim');
  }
  if (SPAM_PUNCTUATION_PATTERN.test(text) || hasExcessiveAllCapsWords(text)) {
    hits.push('policy_excessive_caps');
  }
  return hits;
}

export function hasValidXAgeBucket(ageMin: number, ageMax: number): boolean {
  return (
    Number.isInteger(ageMin) &&
    Number.isInteger(ageMax) &&
    ageMin >= ADS_PLAN_LIMITS.ageLowest &&
    ageMin <= ADS_PLAN_LIMITS.ageHighest &&
    ageMax <= ADS_PLAN_LIMITS.ageHighest &&
    ageMin <= ageMax &&
    X_AGE_BUCKET_FLOORS.some((floor) => floor >= ageMin && floor <= ageMax)
  );
}

export function xTweetLength(headline: string, primaryText: string): number {
  return [...primaryText.trim()].length + [...headline.trim()].length + X_TWEET_LINK_RESERVE;
}

export function adProviderBudgetDecimals(currency: string, provider?: string | null, fallbackDecimals?: (code: string) => number): number {
  const rules = adProviderCampaignRules(provider);
  if (rules.zeroDecimalCurrencies.includes(currency)) return 0;
  if (fallbackDecimals) return Math.min(fallbackDecimals(currency), 2);
  try {
    return Math.min(new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2, 2);
  } catch {
    return 2;
  }
}

// A budget as a person types it: above zero, at most two decimals (the units the Ads screen shows).
export const zAdsBudget = z.string().regex(/^(?!0+(\.0+)?$)\d{1,13}(\.\d{1,2})?$/, 'a decimal above zero, at most 13 digits before the point');
const zCurrency = z.string().regex(/^[A-Z]{3}$/);

export const zAdsLocation = z.strictObject({ country: z.string().regex(/^[A-Z]{2}$/, 'ISO 3166-1 alpha-2'), region: z.string().trim().min(1).max(100).optional() });
export const zAdsTargeting = z.strictObject({
  locations: z.array(zAdsLocation).min(1).max(ADS_PLAN_LIMITS.locationsMax),
  ageMin: z.number().int().min(ADS_PLAN_LIMITS.ageLowest).max(ADS_PLAN_LIMITS.ageHighest),
  ageMax: z.number().int().min(ADS_PLAN_LIMITS.ageLowest).max(ADS_PLAN_LIMITS.ageHighest),
  gender: z.enum(ADS_GENDERS),
  interests: z.array(z.string().trim().min(1).max(ADS_PLAN_LIMITS.interestMax)).max(ADS_PLAN_LIMITS.interestsMax),
});
export type AdsTargeting = z.infer<typeof zAdsTargeting>;

export const zAdsAdVariant = z.strictObject({
  headline: z.string().trim().min(1).max(ADS_PLAN_LIMITS.headlineMax),
  primaryText: z.string().trim().min(1).max(ADS_PLAN_LIMITS.primaryTextMax),
  callToAction: z.enum(ADS_CALLS_TO_ACTION),
  // Optional per-variant creative asset and media file binding (Wave K2, #13207); omitted on legacy plans.
  creativeAssetId: zId.nullable().optional(),
  mediaFileId: zId.nullable().optional(),
});
export type AdsAdVariant = z.infer<typeof zAdsAdVariant>;

// The whole plan, as submitted for approval and shown on the approval card. Placements are automatic: no field.
export const zAdsCampaignPlan = z.strictObject({
  name: z.string().trim().min(1).max(ADS_PLAN_LIMITS.nameMax),
  objective: z.enum(ADS_OBJECTIVES),
  dailyBudget: zAdsBudget,
  startOn: zLocalDate,
  endOn: zLocalDate,
  targeting: zAdsTargeting,
  // Traffic and Engagement send people to a page; Messenger opens a conversation with the Page instead.
  // Keep schema permissive for reading legacy saved drafts; deterministic validatePlan() rejects unsafe or private URLs with link_unsafe before launch.
  linkUrl: z.url({ protocol: /^https$/ }).max(2000).nullable(),
  // The Facebook Page every ad runs as, a channel connection of the org. The launch job stops a plan without one (page_required), so local validation asks for it for every objective.
  pageConnectionId: zId.nullable(),
  // Where the creative comes from: a Social post of the org (its id is kept, never its text) and/or a file of the media library.
  sourcePostId: zId.nullable(),
  mediaFileId: zId.nullable(),
  variants: z.array(zAdsAdVariant).min(1).max(ADS_PLAN_LIMITS.variantsMax),
});
export type AdsCampaignPlan = z.infer<typeof zAdsCampaignPlan>;

// A draft in progress: the name and the objective are all it needs to exist; every other field is filled in as the plan is built, and local
// validation says what is still missing. `null` clears a field.
export const zAdsCampaignPlanDraft = z.strictObject({
  name: zAdsCampaignPlan.shape.name,
  objective: zAdsCampaignPlan.shape.objective,
  dailyBudget: zAdsBudget.nullable().optional(),
  startOn: zLocalDate.nullable().optional(),
  endOn: zLocalDate.nullable().optional(),
  targeting: zAdsTargeting.nullable().optional(),
  linkUrl: zAdsCampaignPlan.shape.linkUrl.optional(),
  pageConnectionId: zId.nullable().optional(),
  sourcePostId: zId.nullable().optional(),
  mediaFileId: zId.nullable().optional(),
  variants: z.array(zAdsAdVariant).max(ADS_PLAN_LIMITS.variantsMax).optional(),
});
export type AdsCampaignPlanDraft = z.infer<typeof zAdsCampaignPlanDraft>;

// Saving a draft: every save names its ad account (the account never changes: an edit names the draft too, and the account must be the draft's own).
// An edit may carry the revision it was made from: a draft someone saved since is refused (ADS_DRAFT_STALE) instead of overwritten.
export const ADS_CAMPAIGN_AI_FIELDS = [
  'name',
  'objective',
  'dailyBudget',
  'startOn',
  'endOn',
  'targeting',
  'linkUrl',
  'pageConnectionId',
  'variants',
] as const;
export type AdsCampaignAiField = (typeof ADS_CAMPAIGN_AI_FIELDS)[number];

export const zAdsCampaignDraftSave = z.strictObject({
  draftId: zId.optional(),
  adAccountId: zId,
  bundleId: zId.nullable().optional(),
  plan: zAdsCampaignPlanDraft,
  expectedRevision: z.number().int().positive().optional(),
  // Optional list of plan fields that originated from Uy AI drafting and were not edited by the human before initial save (#13370).
  aiGeneratedFields: z.array(z.enum(ADS_CAMPAIGN_AI_FIELDS)).max(ADS_CAMPAIGN_AI_FIELDS.length).optional(),
});
export type AdsCampaignDraftSave = z.infer<typeof zAdsCampaignDraftSave>;
export const zAdsCampaignDraftSaveCall = zAdsCampaignDraftSave.extend({ idempotencyKey: zId });
export const zAdsCampaignDraftDiscardCall = z.strictObject({ draftId: zId, idempotencyKey: zId });

// Multi-platform campaign bundle (Wave K3, #13208): one shared SME brief saved as synchronized per-account drafts across
// connected Meta, Google, TikTok (or Sandbox) accounts. Each draft is adapted server-side against `adProviderCampaignRules`
// and summed per currency via `decimal.js`.
export const ADS_BUNDLE_ADAPTATION_CODES = [
  'objective_mapped',
  'page_cleared',
  'media_cleared',
  'cta_mapped',
  'headline_trimmed',
  'primary_text_trimmed',
] as const;
export type AdsBundleAdaptationCode = (typeof ADS_BUNDLE_ADAPTATION_CODES)[number];

export const zAdsCampaignBundlePlan = zAdsCampaignPlanDraft.extend({
  // Optional alias for `mediaFileId` when attaching an asset from the creative/social library.
  creativeAssetId: zId.nullable().optional(),
});
export type AdsCampaignBundlePlan = z.infer<typeof zAdsCampaignBundlePlan>;

export const zAdsCampaignBundleSave = z.strictObject({
  adAccountIds: z.array(zId).min(1).max(10),
  bundleId: zId.optional(),
  plan: zAdsCampaignBundlePlan,
});
export type AdsCampaignBundleSave = z.infer<typeof zAdsCampaignBundleSave>;
export const zAdsCampaignBundleSaveCall = zAdsCampaignBundleSave.extend({ idempotencyKey: zId });

export const zAdsCampaignBundleAdaptation = z.strictObject({
  adAccountId: zId,
  platform: z.enum(AD_WRITABLE_PLATFORMS),
  draftId: zId,
  adaptations: z.array(z.enum(ADS_BUNDLE_ADAPTATION_CODES)),
});
export type AdsCampaignBundleAdaptation = z.infer<typeof zAdsCampaignBundleAdaptation>;

// What local validation says: a machine code (the screen words it in the reader's language), the field it is about, and the numbers it is based
// on. An error stops a submission; a warning only tells.
export const zAdsPlanIssue = z.strictObject({
  code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  severity: z.enum(['error', 'warning']),
  field: z.string().max(64).nullable(),
  params: z.record(z.string().max(64), z.union([z.string().max(200), z.number()])),
});
export type AdsPlanIssue = z.infer<typeof zAdsPlanIssue>;

export const ADS_DRAFT_STATUSES = ['draft', 'approved', 'discarded'] as const;
export type AdsDraftStatus = (typeof ADS_DRAFT_STATUSES)[number];
export const ADS_DRAFT_ORIGINS = ['human', 'ai'] as const;

// The ledger row an approved plan leaves behind (W2-2, #2296): its commitment against the caps and where it stands. Nothing launches until W2-3's writer
// runs a queued one; until then a queued launch only holds its amount, and a person can cancel it.
export const ADS_LAUNCH_STATES = ['queued', 'launching', 'live', 'needs_attention', 'stopped', 'failed', 'cancelled'] as const;
export type AdsLaunchState = (typeof ADS_LAUNCH_STATES)[number];
export const ADS_LAUNCH_OBJECT_LEVELS = ['campaign', 'ad_set', 'creative', 'ad'] as const;
export type AdsLaunchObjectLevel = (typeof ADS_LAUNCH_OBJECT_LEVELS)[number];
// One object the launch created on the ad platform (W2-3..W2-4c): its slot (campaign, ad_set, creative_1..n, ad_1..n), its platform id and name, and what the platform
// later reports when synced.
export const zAdsLaunchObjectView = z.object({
  slot: z.string(),
  level: z.enum(ADS_LAUNCH_OBJECT_LEVELS),
  externalId: z.string(),
  name: z.string(),
  effectiveStatus: z.string().nullable(),
  reviewReason: z.string().nullable(),
});
export type AdsLaunchObjectView = z.infer<typeof zAdsLaunchObjectView>;
export const zAdsLaunchView = z.object({
  id: zId,
  draftId: zId,
  adAccountId: zId,
  state: z.enum(ADS_LAUNCH_STATES),
  // Where the writer is (a code), null before it starts.
  step: z.string().nullable(),
  attempt: z.number().int(),
  currency: zCurrency,
  // The name tag of the objects the launch creates.
  tag: z.string(),
  dailyBudget: z.string(),
  // The largest amount the launch can spend: the budget times the days of the flight.
  amount: z.string(),
  startOn: z.string(),
  endOn: z.string(),
  // The last day it still commits its budget against the caps; null when it commits nothing any more.
  commitUntil: z.string().nullable(),
  stopReason: z.string().nullable(),
  // Whether an owner or an admin has asked to run a `needs_attention` launch again and the writer has not picked the retry up yet (W2-4b..W2-4c).
  retryRequested: z.boolean(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  // A stopped launch's objects at the platform: being paused, paused (or there was nothing to pause), or Ludy gave up (the code says why) and the person pauses them by
  // hand there. null for a launch that is not stopped.
  windDown: z.object({ state: z.enum(['pending', 'done', 'gave_up']), code: z.string().nullable() }).nullable(),
  // The objects this launch has created on the ad platform so far, in creation order.
  objects: z.array(zAdsLaunchObjectView),
  // The provider id of the launch's ad account (`meta_ads`, `sandbox_ads`), so the screen can name the platform it asked.
  provider: z.string(),
  // When Ludy last asked the platform for the states of these objects (#3419): the newest settled read of this launch, whether it worked or not; null for a launch never read.
  statesReadAt: z.string().nullable(),
  // Whether that last read worked; false says the states shown are the last known ones. null for a launch never read. Never carries the platform's own words.
  statesReadOk: z.boolean().nullable(),
  // The management state of a launch that is live (W4, #3835): what it holds now, its objects and the changes asked; absent before it is live.
  manage: zAdsManageStateView.optional(),
});
export type AdsLaunchView = z.infer<typeof zAdsLaunchView>;
// Keeping read (ADR-0053, #3361): open or winding-down launches (ids and state only, owner/admin) to stop spend while Ads is off.
export const zAdsLaunchLiveView = z.object({
  id: zId,
  adAccountId: zId,
  state: z.enum(['queued', 'launching', 'live', 'needs_attention', 'stopped']),
  windDownState: z.enum(['pending', 'done', 'gave_up']).nullable(),
  createdAt: z.string(),
});
export type AdsLaunchLiveView = z.infer<typeof zAdsLaunchLiveView>;
export const zAdsLaunchCancelCall = z.strictObject({ launchId: zId, idempotencyKey: zId });
// Stopping a launch that has started (W2-4a): owners and admins; it keeps the commitment to at least today and the objects at the platform are paused.
export const zAdsLaunchStopCall = z.strictObject({ launchId: zId, idempotencyKey: zId });
// Running a launch that needs attention again (W2-4b): owners and admins; the launch job takes the request with the next attempt.
export const zAdsLaunchRetryCall = z.strictObject({ launchId: zId, idempotencyKey: zId });

// A draft as the builder shows it.
export const zAdsCampaignDraftView = z.object({
  id: zId,
  adAccountId: zId,
  adAccountName: z.string(),
  bundleId: zId.nullable().optional(),
  // The account's own currency; null before its first sync (a plan needs it).
  currency: zCurrency.nullable(),
  status: z.enum(ADS_DRAFT_STATUSES),
  revision: z.number().int(),
  plan: zAdsCampaignPlanDraft,
  origin: z.enum(ADS_DRAFT_ORIGINS),
  // The fields the AI coworker drafted and a person has not changed since (each is marked as drafted and stays editable).
  aiFields: z.array(z.string().max(64)),
  // The largest amount the plan can spend: daily budget times the days of the flight, in the account's currency; null while it cannot be told.
  maxSpend: z.string().nullable(),
  days: z.number().int().nullable(),
  issues: z.array(zAdsPlanIssue),
  // The request for approval waiting in the Inbox, if one is (the draft is frozen while it is).
  pendingProposalId: zId.nullable(),
  // The launch ledger row of an approved draft (W2-2): its commitment and its state; null for a draft that is not approved.
  launch: zAdsLaunchView.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AdsCampaignDraftView = z.infer<typeof zAdsCampaignDraftView>;

export const zAdsCampaignBundleSaved = z.object({
  bundleId: zId,
  drafts: z.array(zAdsCampaignDraftView),
  adaptations: z.array(zAdsCampaignBundleAdaptation),
  // Per-currency sum of `maxSpend` across drafts in the bundle (decimal strings, never JS numbers).
  totalsByCurrency: z.record(zCurrency, z.string()),
});
export type AdsCampaignBundleSaved = z.infer<typeof zAdsCampaignBundleSaved>;

// ---- Ad flights on the Social calendar (W5, #6491): read only, no plan text, no targeting, no platform id ----

// Where a flight stands: a draft being built, a draft whose request waits for approval, or the state of its launch while that is still going or running.
// A cancelled, failed or stopped launch and a discarded draft are no flight.
export const ADS_FLIGHT_STATES = ['draft', 'waiting', 'queued', 'launching', 'live', 'needs_attention'] as const;
export type AdsFlightState = (typeof ADS_FLIGHT_STATES)[number];
// The longest range one read covers (a month view with its edge weeks is 42 days).
export const ADS_FLIGHTS_RANGE_DAYS = 62;
const dayNumber = (d: string): number => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
export const zAdsFlightsInput = z
  .strictObject({ from: zLocalDate, to: zLocalDate })
  .refine((v) => v.to >= v.from && dayNumber(v.to) - dayNumber(v.from) < ADS_FLIGHTS_RANGE_DAYS, `to is not before from, and the range is at most ${ADS_FLIGHTS_RANGE_DAYS} days`);
export const zAdsFlightView = z.object({
  draftId: zId,
  // The launch row once the draft was approved; null for a draft and for one waiting for approval.
  launchId: zId.nullable(),
  state: z.enum(ADS_FLIGHT_STATES),
  // The org's own name for the campaign, as the Campaigns screen shows it.
  name: z.string(),
  objective: z.enum(ADS_OBJECTIVES),
  startOn: zLocalDate,
  endOn: zLocalDate,
  // A decimal string in the account's own currency, never a number; null while a draft has no budget or its account no currency yet.
  dailyBudget: z.string().nullable(),
  currency: zCurrency.nullable(),
  // Whether a person or the AI coworker drafted it.
  origin: z.enum(ADS_DRAFT_ORIGINS),
  sourcePostId: zId.nullable(),
});
export type AdsFlightView = z.infer<typeof zAdsFlightView>;

// ---- The proposal: what is stored when a plan is submitted, and what the approval card shows ----

export const ADS_CAMPAIGN_LAUNCH_COMMAND = 'ads.campaign.launch';
export const ADS_CAMPAIGN_LAUNCH_KIND = 'ads.campaign_launch';
// The payload the target command reads back on approval. `amount` is the largest amount the plan can spend, in `currency`: the database's guard
// compares it with the draft's own. `planHash` binds the exact plan (a change after the request is a new request); the plan is stored whole so the
// card shows what is signed even if the draft is gone.
export const zAdsCampaignLaunchPayload = z.strictObject({
  draftId: zId,
  revision: z.number().int().positive(),
  adAccountId: zId,
  adAccountName: z.string().max(200),
  amount: z.string().regex(/^\d{1,16}(\.\d{1,2})?$/),
  currency: zCurrency,
  days: z.number().int().positive(),
  planHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  // Who wrote the plan and which of its fields the AI coworker drafted and nobody has changed since: AI output is tainted, so the approval card says it
  // (W1b, #2295). The draft is frozen while this request waits, so what is stored here is what stands at the approval.
  origin: z.enum(ADS_DRAFT_ORIGINS).default('human'),
  aiFields: z.array(z.string().max(64)).max(20).default([]),
  plan: zAdsCampaignPlan,
});
export type AdsCampaignLaunchPayload = z.infer<typeof zAdsCampaignLaunchPayload>;

// ---- W1b: asking the AI coworker for a draft ----

// A member asks for a draft of one ad account: the objective and what to promote, in their own words (a Social post's text may be pasted by the
// builder; the post's id is kept). The answer is a draft a person reads, edits and submits like one they wrote.
export const ADS_REQUEST_BRIEF_MAX = 1000;
export const ADS_REQUEST_STATES = ['requested', 'written', 'none'] as const;
export type AdsRequestState = (typeof ADS_REQUEST_STATES)[number];
export const zAdsCampaignRequest = z.strictObject({
  adAccountId: zId,
  objective: z.enum(ADS_OBJECTIVES),
  brief: z.string().trim().min(1).max(ADS_REQUEST_BRIEF_MAX),
  sourcePostId: zId.nullable().optional(),
});
export type AdsCampaignRequest = z.infer<typeof zAdsCampaignRequest>;
export const zAdsCampaignRequestCall = zAdsCampaignRequest.extend({ idempotencyKey: zId });

// A request as the builder shows it. `code` is why there is no draft when the state is `none` (AI_OFF, AI_BUDGET, RATE_LIMITED, AI_ERROR,
// INVALID, EMPTY, FIGURES, LINK, EXPIRED); the screen words it in the reader's language, so a refusal is never silent.
export const zAdsCampaignRequestView = z.object({
  id: zId,
  adAccountId: zId,
  adAccountName: z.string(),
  objective: z.enum(ADS_OBJECTIVES),
  brief: z.string(),
  sourcePostId: zId.nullable(),
  state: z.enum(ADS_REQUEST_STATES),
  code: z.string().nullable(),
  draftId: zId.nullable(),
  requestedAt: z.string(),
  settledAt: z.string().nullable(),
});
export type AdsCampaignRequestView = z.infer<typeof zAdsCampaignRequestView>;
// What asking answers: the request without the member's brief (a command's answer is kept for a week to replay a retry, and the brief is read from the list).
export const zAdsCampaignRequestAsked = zAdsCampaignRequestView.omit({ brief: true, sourcePostId: true });
export type AdsCampaignRequestAsked = z.infer<typeof zAdsCampaignRequestAsked>;

// What the draft job reads (system only): the request, the account's facts and the caps in force, in the account's own currency. Never a customer's text.
export const zAdsCampaignDraftSource = z.strictObject({
  requestId: zId,
  adAccountId: zId,
  provider: z.string().optional(),
  objective: z.enum(ADS_OBJECTIVES),
  brief: z.string(),
  sourcePostId: zId.nullable(),
  currency: zCurrency.nullable(),
  timeZone: z.string().nullable(),
  // The account's own today, so the dates of the plan are never the model's arithmetic.
  today: zLocalDate,
  // The caps in force that apply to this account (its own and the org's), each a decimal in the account's currency.
  dailyCaps: z.array(z.string().regex(/^\d{1,16}(\.\d{1,2})?$/)),
  monthlyCaps: z.array(z.string().regex(/^\d{1,16}(\.\d{1,2})?$/)),
  // Optional bounded org ad-draft preference profile for Uy (#2474); null/omitted when untouched.
  adStyle: zAdsStylePromptProfile.nullable().optional(),
});
export type AdsCampaignDraftSource = z.infer<typeof zAdsCampaignDraftSource>;

// What the job records (system only): a draft written, or why there is none. The plan is the draft's columns; `aiFields` names the ones the AI
// coworker or its deterministic defaults filled, so the builder marks them as drafted.
export const zAdsCampaignDraftRecord = z.discriminatedUnion('outcome', [
  z.strictObject({ requestId: zId, outcome: z.literal('written'), plan: zAdsCampaignPlanDraft, aiFields: z.array(z.string().max(64)).max(20) }),
  z.strictObject({ requestId: zId, outcome: z.literal('none'), code: z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/) }),
]);
export type AdsCampaignDraftRecord = z.infer<typeof zAdsCampaignDraftRecord>;

// ---- Uy AI Ads Autopilot Slice 1 (#13370, Epic #13363): brief-to-campaign draft & multi-variant copy engine ----

export const ADS_AUTOPILOT_DRAFT_STATES = ['ok', 'ai_off', 'paused', 'budget', 'busy', 'refused', 'deterministic'] as const;
export type AdsAutopilotDraftAiState = (typeof ADS_AUTOPILOT_DRAFT_STATES)[number];

export const ADS_AUTOPILOT_CHECK_CODES = [
  'url_safety',
  'budget_bounds',
  'policy_lint',
  'copy_bounds',
  'human_approval_required',
] as const;
export type AdsAutopilotCheckCode = (typeof ADS_AUTOPILOT_CHECK_CODES)[number];

export const zAdsAutopilotDraftInput = z.strictObject({
  adAccountId: zId,
  brief: z.string().trim().min(1).max(ADS_REQUEST_BRIEF_MAX),
  targetAudience: z.string().trim().max(300).optional(),
  objective: z.enum(ADS_OBJECTIVES).optional(),
  // Money caps as decimal strings, never JS numbers (AGENTS.md "Money").
  dailyBudgetCap: zAdsBudget.nullable().optional(),
  totalBudgetCap: zAdsBudget.nullable().optional(),
  durationDays: z.number().int().min(1).max(30).optional(),
  destinationUrl: z.string().trim().max(2000).nullable().optional(),
  language: z.enum(['vi', 'en']).default('vi'),
  mode: z.enum(['auto', 'deterministic']).default('auto'),
});
export type AdsAutopilotDraftInput = z.infer<typeof zAdsAutopilotDraftInput>;

export const zAdsAutopilotVariant = z.strictObject({
  headline: z.string().trim().min(1).max(ADS_PLAN_LIMITS.headlineMax),
  primaryText: z.string().trim().min(1).max(ADS_PLAN_LIMITS.primaryTextMax),
  callToAction: z.enum(ADS_CALLS_TO_ACTION),
  hook: z.string().trim().min(1).max(160),
  creativeBrief: z.string().trim().min(1).max(300),
  policyWarnings: z.array(z.enum(ADS_POLICY_LINT_CODES)),
});
export type AdsAutopilotVariant = z.infer<typeof zAdsAutopilotVariant>;

export const zAdsAutopilotCheckItem = z.strictObject({
  code: z.enum(ADS_AUTOPILOT_CHECK_CODES),
  status: z.enum(['pass', 'warn', 'fail']),
  params: z.record(z.string().max(64), z.union([z.string().max(200), z.number()])),
});
export type AdsAutopilotCheckItem = z.infer<typeof zAdsAutopilotCheckItem>;

export const zAdsAutopilotDraftResult = z.object({
  aiState: z.enum(ADS_AUTOPILOT_DRAFT_STATES),
  deterministicFallback: z.boolean(),
  platform: z.enum(AD_WRITABLE_PLATFORMS),
  currency: zCurrency.nullable(),
  // Ready-to-save draft plan (top 3 variants) compatible with `ads.campaign.draft_save`.
  plan: zAdsCampaignPlanDraft,
  // Full 3-5 generated variants with hooks and creative briefs for user review/selection.
  variants: z.array(zAdsAutopilotVariant).min(3).max(5),
  dailyBudget: z.string().nullable(),
  maxSpend: z.string().nullable(),
  days: z.number().int().min(1).max(30),
  issues: z.array(zAdsPlanIssue),
  checks: z.array(zAdsAutopilotCheckItem),
  generatedAt: z.string(),
});
export type AdsAutopilotDraftResult = z.infer<typeof zAdsAutopilotDraftResult>;
