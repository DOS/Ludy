// SPDX-License-Identifier: AGPL-3.0-only
// Automated Boost inside a monthly spending cap (ads W6, issue #6511, plan docs/plan/ads-write.md W6 and Q8, owner decision 2026-12-04: "Làm, có trần chi tiêu"). An owner turns a rule on
// for an ad account and sets the month's cap, one boost's daily budget and days, the goal, the audience preset, the Facebook Page and what qualifies; approving that proposal IS the
// person's approval of the spend the rule can make, up to the cap. Money is a decimal string in the account's currency, never a number. The rule is switched off by default.
import { z } from 'zod';
import { ADS_BOOST_AUDIENCES, ADS_BOOST_GOALS, zAdsBoostCreative } from './ads-boost.ts';
import { zAdsBudget } from './ads-campaign.ts';
import { zId } from './schemas.ts';

export const ADS_AUTOBOOST_ENABLE_COMMAND = 'ads.autoboost.enable';
export const ADS_AUTOBOOST_ENABLE_KIND = 'ads.autoboost_enable';

// A boost of the rule is a few days; the plan's own longest flight is longer.
export const ADS_AUTOBOOST_DAYS_MAX = 14;
// A post qualifies when it did THRESHOLD times better than usual (Social's own measure, 1 to 100 as a decimal) and went out within the last N days.
export const ADS_AUTOBOOST_WITHIN_DAYS_MAX = 30;
const zThreshold = z.string().regex(/^(?:[1-9]\d{0,1}(?:\.\d{1,2})?|100(?:\.0{1,2})?)$/, 'from 1 to 100, at most two decimals');
// How long an approval of the rule lasts before it must be given again.
export const ADS_AUTOBOOST_APPROVAL_DAYS = 90;

// What an owner asks for: the rule, every value of which the approval freezes.
export const zAdsAutoboostRule = z.strictObject({
  adAccountId: zId,
  goal: z.enum(ADS_BOOST_GOALS),
  audience: z.enum(ADS_BOOST_AUDIENCES),
  pageConnectionId: zId,
  currency: z.string().regex(/^[A-Z]{3}$/),
  // The most the rule may commit in a calendar month of the account, in all its boosts (the days of a flight counted in each month they fall in).
  monthlyCap: zAdsBudget,
  // One boost: its daily budget and its days; the largest amount of a boost is exactly their product.
  dailyBudget: zAdsBudget,
  days: z.number().int().min(1).max(ADS_AUTOBOOST_DAYS_MAX),
  threshold: zThreshold,
  withinDays: z.number().int().min(1).max(ADS_AUTOBOOST_WITHIN_DAYS_MAX),
});
export type AdsAutoboostRule = z.infer<typeof zAdsAutoboostRule>;

// What the proposal stores and the approval runs. `amount` is the monthly cap (the amount the database matches the approval against), `ruleHash` binds every frozen value.
export const zAdsAutoboostEnablePayload = z.strictObject({
  adAccountId: zId,
  adAccountName: z.string().max(200),
  goal: z.enum(ADS_BOOST_GOALS),
  audience: z.enum(ADS_BOOST_AUDIENCES),
  pageConnectionId: zId,
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount: zAdsBudget,
  dailyBudget: zAdsBudget,
  days: z.number().int().min(1).max(ADS_AUTOBOOST_DAYS_MAX),
  threshold: zThreshold,
  withinDays: z.number().int().min(1).max(ADS_AUTOBOOST_WITHIN_DAYS_MAX),
  ruleHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
export type AdsAutoboostEnablePayload = z.infer<typeof zAdsAutoboostEnablePayload>;

export const zAdsAutoboostDisable = z.strictObject({ adAccountId: zId });

// The system's run of one post against a rule. The post's words and link arrive in the input, copied by the caller (Ads reads no Social table), and only its id is kept.
// `aiWorded`: the caller (slice 2: Uy, through the AI budget meter) reworded the creative. AI output is tainted and public ad copy is a message, so such a boost is never launched by the
// rule on its own: it is saved as a draft marked as the AI's and waits for a person, whatever room the cap has. Only the published post's own words launch with no one looking.
export const zAdsAutoboostRunOne = z.strictObject({ ruleId: zId, postId: zId, creative: zAdsBoostCreative, linkUrl: z.url({ protocol: /^https$/ }).max(2000).nullable(), aiWorded: z.boolean().default(false) });
export type AdsAutoboostRunOne = z.infer<typeof zAdsAutoboostRunOne>;

export const ADS_AUTOBOOST_SKIPS = ['rule_off', 'switches_off', 'account_not_ready', 'already_handled', 'post_boosted', 'plan_refused', 'account_cap'] as const;
export type AdsAutoboostSkip = (typeof ADS_AUTOBOOST_SKIPS)[number];
export type AdsAutoboostRun =
  | { outcome: 'launched'; draftId: string; launchId: string; amount: string; currency: string }
  | { outcome: 'needs_approval'; draftId: string; amount: string; currency: string }
  | { outcome: 'skipped'; reason: AdsAutoboostSkip };

// What the Ads screen shows of a rule (never the hash or the proposal id): the values, whether it is on and until when, and what this month holds.
export const zAdsAutoboostStateInput = z.strictObject({ adAccountId: zId.optional() });
// What the sweep reads of the rules that may run now (the system's own query, ads.autoboost.due): each rule's Page, threshold and window as the approval froze them, and the posts already dealt
// with for that rule (active org-wide launches/waiting drafts plus that rule's own refusals, newest first, at most 500), which the sweep does not offer again. Ids and the rule's own numbers only.
export interface AdsAutoboostDueRule {
  ruleId: string;
  pageConnectionId: string;
  goal: (typeof ADS_BOOST_GOALS)[number];
  threshold: string;
  withinDays: number;
  handledPostIds: string[];
}

export interface AdsAutoboostRuleView {
  id: string;
  adAccountId: string;
  // On and its approval still holds. A rule that is switched on whose 90 days have run out is not enabled but `lapsed`: it launches nothing until it is approved again.
  enabled: boolean;
  lapsed: boolean;
  goal: (typeof ADS_BOOST_GOALS)[number];
  audience: (typeof ADS_BOOST_AUDIENCES)[number];
  pageConnectionId: string;
  currency: string;
  monthlyCap: string;
  dailyBudget: string;
  days: number;
  threshold: string;
  withinDays: number;
  expiresAt: string | null;
  // What the rule's boosts commit this calendar month of the account, and what is left of the cap (decimal strings; never negative).
  committedThisMonth: string;
  roomThisMonth: string;
  posts: Array<{ postId: string; outcome: 'launched' | 'needs_approval' | 'refused'; refusal: string | null; amount: string; at: string }>;
}
