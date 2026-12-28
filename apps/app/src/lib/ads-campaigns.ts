// SPDX-License-Identifier: AGPL-3.0-only
// The campaign builder's small rules (W1c, issue #2295, plan docs/plan/ads-write.md): the form a draft is edited in and its way back to the plan the
// server stores, the format problems found before a save, the largest amount a plan can spend (the sentence the approver signs), what a Social post
// pre-fills, and the words for what local validation and the AI coworker's refusals say. The server decides every rule (the checks against the dates,
// the caps and the switches included); these only choose what to show and what to send. Money is a decimal string, never a number.
import {
  ADS_GENDERS,
  ADS_OBJECTIVES,
  ADS_PLAN_LIMITS,
  ADS_REQUEST_BRIEF_MAX,
  adProviderCampaignRules,
  adProviderDefaultObjective,
  isSafeAdsHttpsUrl,
  xTweetLength,
  zAdsBudget,
  zLocalDate,
  type AdsAdVariant,
  type AdsCallToAction,
  type AdsCampaignPlanDraft,
  type AdsCreativeAssetView,
  type AdsLaunchObjectLevel,
  type AdsLaunchObjectView,
  type AdsLaunchView,
  type AdsObjective,
  type AdsPlanIssue,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { Translate } from '../i18n/runtime.ts';
import { adProviderName, isSandboxProvider } from './ads.ts';
import { parseMoneyInput } from './money-input.ts';
import { monthLabel } from './period-lock.ts';

const D = Decimal.clone({ precision: 40 });

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ?draft= is the draft open in the builder and ?account= the ad account shown; each is left out for its default (no draft, the first account).
// ?start= (a calendar day, from the Social calendar, W5 slice 2, #6575) opens a new plan with that first day filled in, and ?ask=1 with it also puts that day in the
// words the AI coworker is asked with; neither does anything for a draft already open.
export interface CampaignsSearch {
  draft?: string;
  account?: string;
  start?: string;
  ask?: true;
}

// A param that fails its check is left out, so the screen falls back to its default instead of an error page (#1513).
export function parseCampaignsSearch(search: Record<string, unknown>): CampaignsSearch {
  const out: CampaignsSearch = {};
  if (typeof search.draft === 'string' && ID.test(search.draft)) out.draft = search.draft.toLowerCase();
  if (typeof search.account === 'string' && ID.test(search.account)) out.account = search.account.toLowerCase();
  if (typeof search.start === 'string' && zLocalDate.safeParse(search.start).success) {
    out.start = search.start;
    if (search.ask === true || search.ask === 'true' || search.ask === 1 || search.ask === '1') out.ask = true;
  }
  return out;
}

export type AdsGender = (typeof ADS_GENDERS)[number];

// What the builder's form holds, each field as typed: '' is "not set yet" for the optional ones. A draft's plan goes in with `planToForm` and comes
// out with `formToPlan`; the same plan makes the same form, so a form that equals its draft's is not dirty.
export interface VariantForm {
  headline: string;
  primaryText: string;
  callToAction: AdsCallToAction;
  creativeAssetId?: string | undefined;
  // `null` means explicitly detached (do not inherit campaign-level mediaFileId); `undefined` means inherit.
  mediaFileId?: string | null | undefined;
}
export interface LocationForm {
  country: string;
  region: string;
}
export interface CampaignForm {
  name: string;
  objective: AdsObjective;
  dailyBudget: string;
  startOn: string;
  endOn: string;
  locations: LocationForm[];
  ageMin: string;
  ageMax: string;
  gender: AdsGender;
  interests: string;
  linkUrl: string;
  pageConnectionId: string;
  // Kept as it is (the post's id is an opaque reference; the builder never keeps the post's text).
  sourcePostId: string;
  mediaFileId: string;
  variants: VariantForm[];
}

// The button a new text starts with: platforms without a separate CTA button use none; Messenger opens a conversation; other placements prefer Learn more or No button.
export function defaultCallToAction(objective: AdsObjective, provider?: string | null): AdsCallToAction {
  const rules = adProviderCampaignRules(provider);
  if (!rules.supportsCallToAction) return 'no_button';
  if (objective === 'messenger' && rules.callsToAction.includes('send_message')) return 'send_message';
  if (objective === 'engagement' && rules.callsToAction.includes('no_button')) return 'no_button';
  return rules.callsToAction[0] ?? 'learn_more';
}
export const blankVariant = (objective: AdsObjective, provider?: string | null): VariantForm => ({
  headline: '',
  primaryText: '',
  callToAction: defaultCallToAction(objective, provider),
});

// A new draft's form: Vietnam, every adult age and gender, one empty text; the rest is left for the person (or the AI coworker) to fill in.
export function emptyForm(objective?: AdsObjective, provider?: string | null): CampaignForm {
  const chosen = objective ?? adProviderDefaultObjective(provider);
  return {
    name: '',
    objective: chosen,
    dailyBudget: '',
    startOn: '',
    endOn: '',
    locations: [{ country: 'VN', region: '' }],
    ageMin: String(ADS_PLAN_LIMITS.ageLowest),
    ageMax: String(ADS_PLAN_LIMITS.ageHighest),
    gender: 'all',
    interests: '',
    linkUrl: '',
    pageConnectionId: '',
    sourcePostId: '',
    mediaFileId: '',
    variants: [blankVariant(chosen, provider)],
  };
}

export function planToForm(plan: AdsCampaignPlanDraft, provider?: string | null): CampaignForm {
  const base = emptyForm(plan.objective, provider);
  const targeting = plan.targeting ?? null;
  const variants = plan.variants ?? [];
  return {
    ...base,
    name: plan.name,
    dailyBudget: plan.dailyBudget ?? '',
    startOn: plan.startOn ?? '',
    endOn: plan.endOn ?? '',
    ...(targeting === null
      ? {}
      : {
          locations: targeting.locations.map((l) => ({ country: l.country, region: l.region ?? '' })),
          ageMin: String(targeting.ageMin),
          ageMax: String(targeting.ageMax),
          gender: targeting.gender,
          interests: targeting.interests.join(', '),
        }),
    linkUrl: plan.linkUrl ?? '',
    pageConnectionId: plan.pageConnectionId ?? '',
    sourcePostId: plan.sourcePostId ?? '',
    mediaFileId: plan.mediaFileId ?? '',
    variants:
      variants.length > 0
        ? variants.map((v) => ({
            headline: v.headline,
            primaryText: v.primaryText,
            callToAction: v.callToAction,
            ...(v.creativeAssetId ? { creativeAssetId: v.creativeAssetId } : {}),
            ...(v.mediaFileId !== undefined ? { mediaFileId: v.mediaFileId } : {}),
          }))
        : base.variants,
  };
}

// The interests as a list: split on commas and new lines, trimmed. A repeat is kept (local validation warns about it, the person decides).
export const parseInterests = (text: string): string[] => text.split(/[,\n]/).map((s) => s.trim()).filter((s) => s !== '');

const isBlankVariant = (v: VariantForm): boolean => v.headline.trim() === '' && v.primaryText.trim() === '';
const AGE = /^\d{1,3}$/;
const validAge = (text: string): boolean => AGE.test(text.trim()) && Number(text) >= ADS_PLAN_LIMITS.ageLowest && Number(text) <= ADS_PLAN_LIMITS.ageHighest;
const validLocation = (l: LocationForm): boolean => /^[A-Z]{2}$/.test(l.country.trim().toUpperCase()) && l.region.trim().length <= 100;
const validLink = (text: string): boolean => text.trim() === '' || isSafeAdsHttpsUrl(text);

// The format problems a save would be refused for (the server's own input check), found before it so each sits under its field. They are not the
// plan's rules: a budget over a cap or an end date before the start is the server's list of issues.
// The daily budget as the server takes it: what was typed ("100.000", "100,000") as the canonical decimal string (#3641), or the text as it is when it is not an
// amount, so the format check says so.
export const budgetTextOf = (text: string): string => parseMoneyInput(text) ?? text.trim();

export type FormProblem = 'nameNeeded' | 'budgetFormat' | 'locationNeeded' | 'countryFormat' | 'ageFormat' | 'interestsFormat' | 'linkFormat' | 'variantIncomplete';
export type ProblemField = 'name' | 'dailyBudget' | 'locations' | 'age' | 'interests' | 'linkUrl' | 'variants';

const blankLocation = (l: LocationForm): boolean => l.country.trim() === '' && l.region.trim() === '';

// The first row of the locations that holds the problem (a row with a country that is not one, or the first row when none has a country at all), so the
// error and the focus go to that row's field.
export function badLocationIndex(form: Pick<CampaignForm, 'locations'>): number {
  const bad = form.locations.findIndex((l) => !blankLocation(l) && !validLocation(l));
  return bad >= 0 ? bad : 0;
}

export function formProblems(form: CampaignForm, provider?: string | null): Partial<Record<ProblemField, FormProblem>> {
  const rules = adProviderCampaignRules(provider);
  const out: Partial<Record<ProblemField, FormProblem>> = {};
  if (form.name.trim() === '') out.name = 'nameNeeded';
  if (form.dailyBudget.trim() !== '' && !zAdsBudget.safeParse(budgetTextOf(form.dailyBudget)).success) out.dailyBudget = 'budgetFormat';
  if (form.locations.every(blankLocation)) out.locations = 'locationNeeded';
  else if (form.locations.some((l) => !blankLocation(l) && !validLocation(l))) out.locations = 'countryFormat';
  if (!validAge(form.ageMin) || !validAge(form.ageMax)) out.age = 'ageFormat';
  const interests = parseInterests(form.interests);
  // The server counts a text in UTF-16 units, so does this (never code points: an emoji is two).
  if (interests.length > ADS_PLAN_LIMITS.interestsMax || interests.some((i) => i.length > ADS_PLAN_LIMITS.interestMax)) out.interests = 'interestsFormat';
  // A Meta/sandbox Messenger ad opens a conversation without a URL; Google/TikTok/X always check destination link format.
  if ((rules.requiresLinkUrlAlways || form.objective !== 'messenger') && !validLink(form.linkUrl)) out.linkUrl = 'linkFormat';
  if (form.variants.some((v) => !isBlankVariant(v) && (v.headline.trim() === '' || v.primaryText.trim() === ''))) out.variants = 'variantIncomplete';
  return out;
}

// The plan a form stands for, ready to save (only after the format problems are cleared). A text with nothing typed is left out; a location with no
// country is too; the audience is a whole or nothing (a form without one is refused first, so nothing typed is dropped).
export function formToPlan(form: CampaignForm, provider?: string | null): AdsCampaignPlanDraft {
  const rules = adProviderCampaignRules(provider);
  const locations = form.locations
    .filter((l) => l.country.trim() !== '')
    .map((l) => (l.region.trim() === '' ? { country: l.country.trim().toUpperCase() } : { country: l.country.trim().toUpperCase(), region: l.region.trim() }));
  const targeting =
    locations.length > 0 && validAge(form.ageMin) && validAge(form.ageMax)
      ? { locations, ageMin: Number(form.ageMin), ageMax: Number(form.ageMax), gender: form.gender, interests: parseInterests(form.interests) }
      : null;
  const variants: AdsAdVariant[] = form.variants
    .filter((v) => !isBlankVariant(v))
    .map((v) => ({
      headline: v.headline.trim(),
      primaryText: v.primaryText.trim(),
      callToAction: !rules.supportsCallToAction && !rules.callsToAction.includes(v.callToAction) ? defaultCallToAction(form.objective, provider) : v.callToAction,
      ...(v.creativeAssetId ? { creativeAssetId: v.creativeAssetId } : {}),
      ...(v.mediaFileId !== undefined ? { mediaFileId: v.mediaFileId } : {}),
    }));
  return {
    name: form.name.trim(),
    objective: form.objective,
    dailyBudget: form.dailyBudget.trim() === '' ? null : budgetTextOf(form.dailyBudget),
    startOn: form.startOn === '' ? null : form.startOn,
    endOn: form.endOn === '' ? null : form.endOn,
    targeting,
    // Meta/sandbox Messenger drops linkUrl; non-Meta platforms drop pageConnectionId.
    linkUrl: (!rules.requiresLinkUrlAlways && form.objective === 'messenger') || form.linkUrl.trim() === '' ? null : form.linkUrl.trim(),
    pageConnectionId: !rules.requiresFacebookPage || form.pageConnectionId === '' ? null : form.pageConnectionId,
    sourcePostId: form.sourcePostId === '' ? null : form.sourcePostId,
    mediaFileId: form.mediaFileId === '' ? null : form.mediaFileId,
    variants,
  };
}

// What a plan holds once it has been through the form: the form edits this, so a draft is dirty when its form's plan is not this one.
const settled = (plan: AdsCampaignPlanDraft, provider?: string | null): string => JSON.stringify(formToPlan(planToForm(plan, provider), provider));
export const isDirty = (form: CampaignForm, plan: AdsCampaignPlanDraft, provider?: string | null): boolean => JSON.stringify(formToPlan(form, provider)) !== settled(plan, provider);

// The fields the AI coworker drafted that the form still has as drafted: one edited since is no longer the AI's, the way the server counts it. A field the
// AI coworker left empty (a link it had no words for) is not marked: there is nothing of its there.
const AI_FIELDS = ['name', 'dailyBudget', 'startOn', 'endOn', 'targeting', 'linkUrl', 'variants'] as const;
export type AiField = (typeof AI_FIELDS)[number];
const filled = (value: unknown): boolean => value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0);
export function draftedFields(form: CampaignForm, draft: { plan: AdsCampaignPlanDraft; aiFields: readonly string[] }, provider?: string | null): AiField[] {
  const now = formToPlan(form, provider);
  const then = formToPlan(planToForm(draft.plan, provider), provider);
  return AI_FIELDS.filter((field) => draft.aiFields.includes(field) && filled(then[field]) && JSON.stringify(now[field] ?? null) === JSON.stringify(then[field] ?? null));
}

export interface TextCounterSpec {
  count: number;
  max: number;
  hard: boolean;
  over: boolean;
}
export interface VariantCounters {
  headline: TextCounterSpec;
  primaryText: TextCounterSpec;
  combined: TextCounterSpec | null;
}
export function variantCounters(variant: Pick<VariantForm, 'headline' | 'primaryText'>, provider?: string | null): VariantCounters {
  const rules = adProviderCampaignRules(provider);
  const headlineCount = [...variant.headline].length;
  const primaryCount = [...variant.primaryText].length;
  const headlineMax = rules.headlineHardMax ?? rules.headlineSoft ?? ADS_PLAN_LIMITS.headlineMax;
  const primaryMax = rules.primaryTextHardMax ?? rules.primaryTextSoft ?? ADS_PLAN_LIMITS.primaryTextMax;
  const combinedCount = rules.combinedTweetMax !== null ? xTweetLength(variant.headline, variant.primaryText) : null;
  return {
    headline: { count: headlineCount, max: headlineMax, hard: rules.headlineHardMax !== null, over: headlineCount > headlineMax },
    primaryText: { count: primaryCount, max: primaryMax, hard: rules.primaryTextHardMax !== null, over: primaryCount > primaryMax },
    combined:
      combinedCount !== null && rules.combinedTweetMax !== null
        ? { count: combinedCount, max: rules.combinedTweetMax, hard: true, over: combinedCount > rules.combinedTweetMax }
        : null,
  };
}

// ---- The largest amount a plan can spend ----

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayNumber = (day: string): number | null => (DAY.test(day) && zLocalDate.safeParse(day).success ? Date.parse(`${day}T00:00:00Z`) / 86_400_000 : null);

// The days of a flight, the first and the last included; null while a date is missing or the flight is backwards.
export function flightDays(startOn: string, endOn: string): number | null {
  const start = dayNumber(startOn);
  const end = dayNumber(endOn);
  return start === null || end === null || end < start ? null : end - start + 1;
}

// The daily budget times the days, exactly: the number the approver signs (the server works out the same one). Null while it cannot be told.
export function maxSpendOf(form: Pick<CampaignForm, 'dailyBudget' | 'startOn' | 'endOn'>): { amount: string; days: number } | null {
  const budget = budgetTextOf(form.dailyBudget);
  const days = flightDays(form.startOn, form.endOn);
  if (days === null || days > ADS_PLAN_LIMITS.daysMax || !zAdsBudget.safeParse(budget).success) return null;
  return { amount: new D(budget).times(days).toFixed(), days };
}

// Total max spend across multiple same-currency ad accounts in a bundle, using exact decimal arithmetic.
export function bundleMaxSpendOf(perAccountAmount: string, accountCount: number): string {
  return new D(perAccountAmount).times(accountCount).toFixed();
}

// Why the largest amount cannot be told: the dates and the budget are all given but the flight is backwards or longer than the most ('dates'), or something
// is still missing ('none').
export function maxSpendHint(form: Pick<CampaignForm, 'dailyBudget' | 'startOn' | 'endOn'>): 'dates' | 'none' {
  return form.startOn !== '' && form.endOn !== '' && zAdsBudget.safeParse(budgetTextOf(form.dailyBudget)).success ? 'dates' : 'none';
}

// ---- Starting from a Social post ----

// Cut at a word, with an ellipsis, where the text is longer than the limit; a text within it is returned as it is. The limits are the server's, which
// counts UTF-16 units (an emoji is two), so the text is counted the same way and never cut inside a pair.
export function cutAt(text: string, max: number): string {
  const whole = text.trim();
  if (whole.length <= max) return whole;
  let end = max - 1;
  const last = whole.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  const head = whole.slice(0, end);
  const space = head.lastIndexOf(' ');
  return `${(space > max / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

export interface PostStart {
  name: string;
  brief: string;
  headline: string;
  primaryText: string;
  linkUrl: string;
  sourcePostId: string;
}

// What a Social post pre-fills: its words in the request for the AI coworker's draft (up to what a request takes), and a first text of the ad within the
// platforms' copy limits. The post is read through Social's own query; only its id is kept in the plan, as an opaque reference.
export function startFromPost(post: { id: string; title: string | null; body: string; linkUrl: string | null }, provider?: string | null): PostStart {
  const rules = adProviderCampaignRules(provider);
  const title = (post.title ?? '').trim();
  const body = post.body.trim();
  const firstLine = body.split('\n').find((line) => line.trim() !== '') ?? '';
  const headlineLimit = rules.headlineHardMax ?? rules.headlineSoft ?? ADS_PLAN_LIMITS.headlineSoft;
  const primaryLimit = rules.primaryTextHardMax ?? rules.primaryTextSoft ?? ADS_PLAN_LIMITS.primaryTextSoft;
  return {
    name: cutAt(title || firstLine, 60),
    brief: cutAt([title, body].filter((s) => s !== '').join('\n\n'), ADS_REQUEST_BRIEF_MAX),
    headline: cutAt(title || firstLine, headlineLimit),
    primaryText: cutAt(body, primaryLimit),
    linkUrl: post.linkUrl !== null && validLink(post.linkUrl) ? post.linkUrl.trim() : '',
    sourcePostId: post.id,
  };
}

// The builder's form for a new draft that starts from a post.
export function formFromPost(start: PostStart, objective?: AdsObjective, provider?: string | null): CampaignForm {
  const form = emptyForm(objective, provider);
  return { ...form, name: start.name, linkUrl: start.linkUrl, sourcePostId: start.sourcePostId, variants: [{ ...form.variants[0]!, headline: start.headline, primaryText: start.primaryText }] };
}

// A new plan that starts on a day picked on the Social calendar (W5 slice 2, #6575): only the first day is filled in; the end, the budget and the rest are the
// person's (or the AI coworker's), and the server checks the dates against the caps when it is saved.
export const formForDay = (day: string, objective?: AdsObjective, provider?: string | null): CampaignForm => ({ ...emptyForm(objective, provider), startOn: day });

// Seed a new campaign draft from a Creative Asset Studio item and selected copy variant (Wave K2, #13207).
export function formFromCreative(
  asset: AdsCreativeAssetView,
  variantIndex: number,
  objective?: AdsObjective,
  provider?: string | null,
): CampaignForm {
  const form = emptyForm(objective, provider);
  const rules = adProviderCampaignRules(provider);
  const rawList =
    asset.copyVariants.length > 0
      ? asset.copyVariants
      : [{ headline: asset.headline, primaryText: asset.primaryText, callToAction: asset.cta }];
  const chosenIdx = variantIndex >= 0 && variantIndex < rawList.length ? variantIndex : 0;
  const ordered = [rawList[chosenIdx]!, ...rawList.filter((_, i) => i !== chosenIdx)].slice(0, ADS_PLAN_LIMITS.variantsMax);
  const variants: VariantForm[] = ordered.map((v) => {
    let headline = cutAt(v.headline, rules.headlineHardMax ?? ADS_PLAN_LIMITS.headlineMax);
    let primaryText = cutAt(v.primaryText, rules.primaryTextHardMax ?? ADS_PLAN_LIMITS.primaryTextMax);
    if (rules.combinedTweetMax !== null && xTweetLength(headline, primaryText) > rules.combinedTweetMax) {
      const budget = Math.max(2, rules.combinedTweetMax - xTweetLength('', ''));
      const headlineCap = Math.max(1, Math.min(ADS_PLAN_LIMITS.headlineMax, budget - 1));
      headline = cutAt(headline, headlineCap);
      const primaryCap = Math.max(1, budget - [...headline.trim()].length);
      primaryText = cutAt(primaryText, primaryCap);
    }
    const callToAction: AdsCallToAction =
      rules.requiresFacebookPage && form.objective === 'messenger'
        ? 'send_message'
        : rules.callsToAction.includes(v.callToAction)
          ? v.callToAction
          : defaultCallToAction(form.objective, provider);
    return {
      headline,
      primaryText,
      callToAction,
      ...(rules.supportsMedia ? { creativeAssetId: asset.id, mediaFileId: asset.fileId } : {}),
    };
  });
  return {
    ...form,
    name: cutAt(ordered[0]?.headline || asset.headline, 60),
    mediaFileId: rules.supportsMedia ? asset.fileId : '',
    variants,
  };
}

// ---- Words ----

// The plan fields a validation issue names, in words (an unknown one is shown as it is). Every key is spelled out: a computed key would make the typed
// translator's key type unmanageable for the compiler.
function fieldName(field: string | null, t: Translate): string {
  switch (field) {
    case 'objective':
      return t('ads.campaigns.fieldName.objective');
    case 'dailyBudget':
      return t('ads.campaigns.fieldName.dailyBudget');
    case 'startOn':
      return t('ads.campaigns.fieldName.startOn');
    case 'endOn':
      return t('ads.campaigns.fieldName.endOn');
    case 'targeting':
      return t('ads.campaigns.fieldName.targeting');
    case 'variants':
      return t('ads.campaigns.fieldName.variants');
    case 'linkUrl':
      return t('ads.campaigns.fieldName.linkUrl');
    case 'pageConnectionId':
      return t('ads.campaigns.fieldName.pageConnectionId');
    case 'mediaFileId':
      return t('ads.campaigns.fieldName.mediaFileId');
    default:
      return field ?? '';
  }
}

// A number of a finding as the text an argument of a message takes.
const text = (value: string | number | undefined): string => String(value ?? '');
const providerLabel = (raw: string | number | undefined, t: Translate): string => {
  const id = text(raw);
  return id === '' || isSandboxProvider(id) ? t('ads.campaigns.statesReadPlatform') : adProviderName(id);
};
const safeObjectiveLabel = (raw: string | number | undefined, t: Translate): string => {
  const id = text(raw);
  return (ADS_OBJECTIVES as readonly string[]).includes(id) ? objectiveText(id as AdsObjective, t) : id;
};

// What local validation found, in one sentence each, from the machine code and its numbers (never a Vietnamese sentence the server wrote). A code this
// build does not know is shown as it is, so a newer server never hides a finding.
// A day of a finding is shown as the date fields write it (`date`, from the format helper of the reader's language), a month as MM/YYYY.
export function issueText(issue: AdsPlanIssue, t: Translate, date: (day: string) => string = (day) => day): string {
  const p = issue.params;
  switch (issue.code) {
    case 'missing_field':
      return t('ads.campaigns.issue.missing_field', { field: fieldName(issue.field, t) });
    case 'objective_unsupported':
      return t('ads.campaigns.issue.objective_unsupported', { objective: safeObjectiveLabel(p.objective, t), platform: providerLabel(p.provider, t) });
    case 'media_unsupported':
      return t('ads.campaigns.issue.media_unsupported', { platform: providerLabel(p.provider, t) });
    case 'link_unsafe':
      return t('ads.campaigns.issue.link_unsafe');
    case 'end_before_start':
      return t('ads.campaigns.issue.end_before_start');
    case 'start_in_past':
      return t('ads.campaigns.issue.start_in_past', { today: date(text(p.today)) });
    case 'flight_too_long':
      return t('ads.campaigns.issue.flight_too_long', { max: text(p.max), days: text(p.days) });
    case 'age_range':
      return t('ads.campaigns.issue.age_range');
    case 'age_bucket_unsupported':
      return t('ads.campaigns.issue.age_bucket_unsupported');
    case 'interests_repeated':
      return t('ads.campaigns.issue.interests_repeated');
    case 'headline_too_long':
      return t('ads.campaigns.issue.headline_too_long', { variant: text(p.variant), max: text(p.max) });
    case 'headline_long':
      return t('ads.campaigns.issue.headline_long', { variant: text(p.variant), soft: text(p.soft) });
    case 'primary_text_too_long':
      return t('ads.campaigns.issue.primary_text_too_long', { variant: text(p.variant), max: text(p.max) });
    case 'primary_text_long':
      return t('ads.campaigns.issue.primary_text_long', { variant: text(p.variant), soft: text(p.soft) });
    case 'x_post_too_long':
      return t('ads.campaigns.issue.x_post_too_long', { variant: text(p.variant), count: text(p.count), max: text(p.max) });
    case 'call_to_action_unsupported':
      return t('ads.campaigns.issue.call_to_action_unsupported', { variant: text(p.variant), platform: providerLabel(p.provider, t) });
    case 'messenger_call_to_action':
      return t('ads.campaigns.issue.messenger_call_to_action', { variant: text(p.variant) });
    case 'policy_prohibited_claim':
      return t('ads.campaigns.issue.policy_prohibited_claim', { variant: text(p.variant) });
    case 'policy_excessive_caps':
      return t('ads.campaigns.issue.policy_excessive_caps', { variant: text(p.variant) });
    case 'vnd_budget_below_floor':
      return t('ads.campaigns.issue.vnd_budget_below_floor', { floor: text(p.floor), currency: text(p.currency) });
    case 'page_not_found':
      return t('ads.campaigns.issue.page_not_found');
    case 'account_currency_unknown':
      return t('ads.campaigns.issue.account_currency_unknown');
    case 'currency_unsupported':
      return t('ads.campaigns.issue.currency_unsupported', { currency: text(p.currency), platform: providerLabel(p.provider, t) });
    case 'budget_decimals':
      return t('ads.campaigns.issue.budget_decimals', { currency: text(p.currency) });
    case 'budget_too_high':
      return t('ads.campaigns.issue.budget_too_high', { max: text(p.max), currency: text(p.currency) });
    case 'cap_currency':
      return t('ads.campaigns.issue.cap_currency', { currency: text(p.currency) });
    case 'no_cap':
      return t('ads.campaigns.issue.no_cap');
    case 'daily_cap_exceeded':
      return t('ads.campaigns.issue.daily_cap_exceeded');
    case 'monthly_cap_exceeded':
      return t('ads.campaigns.issue.monthly_cap_exceeded', { month: monthLabel(text(p.month)) });
    case 'writing_off':
      return t('ads.campaigns.issue.writing_off');
    case 'account_not_enabled':
      return t('ads.campaigns.issue.account_not_enabled');
    case 'launches_blocked':
      return t('ads.campaigns.issue.launches_blocked');
    default:
      return issue.code;
  }
}

// Why there is no draft, in the reader's language: the meter's refusal (AI_BUDGET) and the rest, each in words, never silent. A code this build does not
// know falls back to the general line.
export function refusalText(code: string | null, t: Translate): string {
  switch (code) {
    case 'AI_OFF':
      return t('ads.campaigns.refusal.AI_OFF');
    case 'AI_BUDGET':
      return t('ads.campaigns.refusal.AI_BUDGET');
    case 'RATE_LIMITED':
      return t('ads.campaigns.refusal.RATE_LIMITED');
    case 'AI_ERROR':
      return t('ads.campaigns.refusal.AI_ERROR');
    case 'INVALID':
      return t('ads.campaigns.refusal.INVALID');
    case 'EMPTY':
      return t('ads.campaigns.refusal.EMPTY');
    case 'FIGURES':
      return t('ads.campaigns.refusal.FIGURES');
    case 'LINK':
      return t('ads.campaigns.refusal.LINK');
    case 'EXPIRED':
      return t('ads.campaigns.refusal.EXPIRED');
    default:
      return t('ads.campaigns.requestNone');
  }
}

export const objectiveText = (objective: AdsObjective, t: Translate): string => {
  switch (objective) {
    case 'traffic':
      return t('ads.campaigns.objective.traffic');
    case 'engagement':
      return t('ads.campaigns.objective.engagement');
    case 'messenger':
      return t('ads.campaigns.objective.messenger');
  }
};

export const callToActionText = (cta: AdsCallToAction, t: Translate): string => {
  switch (cta) {
    case 'learn_more':
      return t('ads.campaigns.cta.learn_more');
    case 'shop_now':
      return t('ads.campaigns.cta.shop_now');
    case 'sign_up':
      return t('ads.campaigns.cta.sign_up');
    case 'contact_us':
      return t('ads.campaigns.cta.contact_us');
    case 'send_message':
      return t('ads.campaigns.cta.send_message');
    case 'no_button':
      return t('ads.campaigns.cta.no_button');
  }
};

export const genderText = (gender: AdsGender, t: Translate): string => {
  switch (gender) {
    case 'all':
      return t('ads.campaigns.genders.all');
    case 'male':
      return t('ads.campaigns.genders.male');
    case 'female':
      return t('ads.campaigns.genders.female');
  }
};

// The words of a format problem under its field.
export function problemText(problem: FormProblem, t: Translate): string {
  switch (problem) {
    case 'nameNeeded':
      return t('ads.campaigns.problem.nameNeeded');
    case 'budgetFormat':
      return t('ads.campaigns.problem.budgetFormat');
    case 'locationNeeded':
      return t('ads.campaigns.problem.locationNeeded');
    case 'countryFormat':
      return t('ads.campaigns.problem.countryFormat');
    case 'ageFormat':
      return t('ads.campaigns.problem.ageFormat');
    case 'interestsFormat':
      return t('ads.campaigns.problem.interestsFormat');
    case 'linkFormat':
      return t('ads.campaigns.problem.linkFormat');
    case 'variantIncomplete':
      return t('ads.campaigns.problem.variantIncomplete');
  }
}

// Plain words for why a launch needs attention or failed (W2-4c, #2296). Any newer server code not yet listed falls back to the code itself so nothing is hidden.
export function launchReasonText(reason: string | null, t: Translate): string {
  switch (reason) {
    case 'platform_refused':
      return t('ads.campaigns.launchReason.platform_refused');
    case 'token_expired':
      return t('ads.campaigns.launchReason.token_expired');
    case 'cannot_run_ads':
      return t('ads.campaigns.launchReason.cannot_run_ads');
    case 'targeting_unknown':
      return t('ads.campaigns.launchReason.targeting_unknown');
    case 'zone_unknown':
      return t('ads.campaigns.launchReason.zone_unknown');
    case 'page_inactive':
      return t('ads.campaigns.launchReason.page_inactive');
    case 'cap_lowered':
      return t('ads.campaigns.launchReason.cap_lowered');
    case 'reconcile_unclear':
      return t('ads.campaigns.launchReason.reconcile_unclear');
    case 'object_missing':
      return t('ads.campaigns.launchReason.object_missing');
    case 'step_failed':
      return t('ads.campaigns.launchReason.step_failed');
    case 'page_required':
      return t('ads.campaigns.launchReason.page_required');
    case 'link_url_required':
      return t('ads.campaigns.launchReason.link_url_required');
    case 'link_url_invalid':
      return t('ads.campaigns.launchReason.link_url_invalid');
    case 'objective_unsupported':
      return t('ads.campaigns.launchReason.objective_unsupported');
    case 'call_to_action_unsupported':
      return t('ads.campaigns.launchReason.call_to_action_unsupported');
    case 'currency_unsupported':
      return t('ads.campaigns.launchReason.currency_unsupported');
    case 'media_unsupported':
      return t('ads.campaigns.launchReason.media_unsupported');
    case 'flight_over':
      return t('ads.campaigns.launchReason.flight_over');
    case 'plan_changed':
      return t('ads.campaigns.launchReason.plan_changed');
    default:
      return reason ?? '-';
  }
}

export function launchObjectLevelText(level: AdsLaunchObjectLevel, t: Translate): string {
  switch (level) {
    case 'campaign':
      return t('ads.campaigns.objectLevel.campaign');
    case 'ad_set':
      return t('ads.campaigns.objectLevel.ad_set');
    case 'creative':
      return t('ads.campaigns.objectLevel.creative');
    case 'ad':
      return t('ads.campaigns.objectLevel.ad');
  }
}

// The platform's own status of an object (`effective_status`, issue #3301) in words, for the statuses Ludy knows; any other is shown as the text it is. The platform's words
// are tainted: this returns text and the screen renders it as text, never as markup.
function platformStatusText(status: string, t: Translate): string {
  const lower = status.toLowerCase();
  switch (lower) {
    case 'active':
    case 'enabled':
    case 'enable':
      return t('ads.campaigns.objectStatus.active');
    case 'eligible':
      return t('ads.campaigns.objectStatus.eligible');
    case 'limited':
      return t('ads.campaigns.objectStatus.limited');
    case 'not_eligible':
      return t('ads.campaigns.objectStatus.not_eligible');
    case 'misconfigured':
      return t('ads.campaigns.objectStatus.misconfigured');
    case 'paused':
    case 'disable':
      return t('ads.campaigns.objectStatus.paused');
    case 'draft':
      return t('ads.campaigns.objectStatus.draft');
    case 'ended':
    case 'expired':
      return t('ads.campaigns.objectStatus.ended');
    case 'archived':
      return t('ads.campaigns.objectStatus.archived');
    case 'pending':
      return t('ads.campaigns.objectStatus.pending');
    case 'pending_review':
      return t('ads.campaigns.objectStatus.pending_review');
    case 'in_process':
      return t('ads.campaigns.objectStatus.in_process');
    case 'preapproved':
      return t('ads.campaigns.objectStatus.preapproved');
    case 'disapproved':
      return t('ads.campaigns.objectStatus.disapproved');
    case 'with_issues':
      return t('ads.campaigns.objectStatus.with_issues');
    case 'campaign_paused':
      return t('ads.campaigns.objectStatus.campaign_paused');
    case 'adset_paused':
      return t('ads.campaigns.objectStatus.adset_paused');
    case 'pending_billing_info':
      return t('ads.campaigns.objectStatus.pending_billing_info');
    case 'deleted':
    case 'removed':
      return t('ads.campaigns.objectStatus.deleted');
    default:
      if (lower.endsWith('_delivery_ok') || lower.endsWith('_enable')) return t('ads.campaigns.objectStatus.active');
      if (lower.endsWith('_delete')) return t('ads.campaigns.objectStatus.deleted');
      if (lower.endsWith('_not_start')) return t('ads.campaigns.objectStatus.paused');
      if (lower.endsWith('_budget_exceed') || lower.endsWith('_balance_exceed')) return t('ads.campaigns.objectStatus.limited');
      return status;
  }
}

// The reason a review gave, a short code the sync stored (never the platform's own sentence): the codes Ludy words, `issue_<n>` (the platform's own issue code),
// `feedback_<reason>`, and `x_<reason>` as text, and any other code as it is.
export function reviewReasonText(reason: string, t: Translate): string {
  switch (reason) {
    case 'in_review':
      return t('ads.campaigns.objectReason.in_review');
    case 'in_process':
      return t('ads.campaigns.objectReason.in_process');
    case 'deleted_at_platform':
      return t('ads.campaigns.objectReason.deleted_at_platform');
    case 'disapproved':
      return t('ads.campaigns.objectReason.disapproved');
    case 'area_of_interest_only':
      return t('ads.campaigns.objectReason.area_of_interest_only');
    case 'not_servable':
      return t('ads.campaigns.objectReason.not_servable');
    case 'campaign_paused':
      return t('ads.campaigns.objectReason.campaign_paused');
    case 'ad_group_paused':
      return t('ads.campaigns.objectReason.ad_group_paused');
  }
  const issue = /^issue_(\d{1,12})$/.exec(reason);
  if (issue) return t('ads.campaigns.objectReason.issue', { code: issue[1] ?? '' });
  const feedback = /^(?:feedback|x)_([a-z0-9_]{1,51})$/.exec(reason);
  if (feedback) return t('ads.campaigns.objectReason.feedback', { reason: (feedback[1] ?? '').replace(/_/g, ' ') });
  return reason;
}

// What status to show for a platform object created by a launch: if the platform's own status has been synced (`effectiveStatus`), show that (and any review reason);
// otherwise derive from the launch state (every object is created paused until the launch is live).
export function launchObjectStatusText(obj: AdsLaunchObjectView, launch: AdsLaunchView, t: Translate): string {
  if (obj.effectiveStatus !== null) {
    const base = platformStatusText(obj.effectiveStatus, t);
    return obj.reviewReason ? `${base} (${reviewReasonText(obj.reviewReason, t)})` : base;
  }
  if (launch.state === 'live' && obj.level !== 'creative') return t('ads.campaigns.objectStatus.active');
  return t('ads.campaigns.objectStatus.paused');
}

// The colour of that status: green when it delivers, red when the platform refused it or found a problem, amber while a review is open, plain otherwise.
export function launchObjectStatusVariant(obj: AdsLaunchObjectView, launch: AdsLaunchView): 'success' | 'warning' | 'destructive' | 'outline' {
  if (obj.effectiveStatus !== null) {
    const lower = obj.effectiveStatus.toLowerCase();
    switch (lower) {
      case 'active':
      case 'enabled':
      case 'enable':
      case 'eligible':
        return launch.state === 'live' ? 'success' : 'outline';
      case 'disapproved':
      case 'with_issues':
      case 'not_eligible':
      case 'misconfigured':
        return 'destructive';
      case 'limited':
      case 'pending':
      case 'pending_review':
      case 'in_process':
      case 'preapproved':
      case 'pending_billing_info':
        return 'warning';
      default:
        if (lower.endsWith('_delivery_ok') || lower.endsWith('_enable')) return launch.state === 'live' ? 'success' : 'outline';
        if (lower.endsWith('_balance_exceed') || lower.endsWith('_budget_exceed')) return 'warning';
        return 'outline';
    }
  }
  return launch.state === 'live' && obj.level !== 'creative' ? 'success' : 'outline';
}

// The line that says when Ludy last asked the platform about a launch's objects (#3419), and whether that read failed (then the states shown are the last known ones). null for a
// launch never read: no line at all, never an empty label or an epoch. The platform is named from the account's provider; the sandbox and an unknown provider say "the ad platform".
export function statesReadNote(launch: AdsLaunchView, t: Translate, dateTime: (value: string) => string): { text: string; failed: boolean } | null {
  if (launch.statesReadAt === null || launch.statesReadOk === null) return null;
  const platform = launch.provider === '' || isSandboxProvider(launch.provider) ? t('ads.campaigns.statesReadPlatform') : adProviderName(launch.provider);
  const values = { platform, time: dateTime(launch.statesReadAt) };
  return launch.statesReadOk ? { text: t('ads.campaigns.statesReadOk', values), failed: false } : { text: t('ads.campaigns.statesReadFailed', values), failed: true };
}

export function launchStateBadge(
  launch: AdsLaunchView,
  t: Translate,
): { label: string; variant: 'success' | 'warning' | 'destructive' | 'outline' } {
  switch (launch.state) {
    case 'live':
      return { label: t('ads.campaigns.launchState.live'), variant: 'success' };
    case 'launching':
      return { label: launch.step === 'paused' ? t('ads.campaigns.launchState.paused') : t('ads.campaigns.launchState.launching'), variant: 'outline' };
    case 'needs_attention':
      return { label: t('ads.campaigns.launchState.needs_attention'), variant: 'warning' };
    case 'failed':
      return { label: t('ads.campaigns.launchState.failed'), variant: 'destructive' };
    case 'stopped':
      return { label: t('ads.campaigns.launchState.stopped'), variant: 'outline' };
    case 'cancelled':
      return { label: t('ads.campaigns.launchState.cancelled'), variant: 'outline' };
    case 'queued':
      return { label: t('ads.campaigns.launchState.queued'), variant: 'outline' };
  }
}
