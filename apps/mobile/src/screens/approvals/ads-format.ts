// SPDX-License-Identifier: AGPL-3.0-only
// Typed VI/EN formatter for Uy Ads proposals on mobile (Wave K3, #13208): renders platform, objective,
// daily budget, max spend, schedule, audience, creative preview info, and localized CTA labels without raw enum keys or UUIDs.

import type { AdsProposalChange, AdsProposalDetail } from './model.ts';
import type { Translate } from '../../i18n.ts';
import { formatDateShort, formatMoney, type Locale } from './format.ts';

export interface AdsVariantPreview {
  readonly index: number;
  readonly headline: string;
  readonly ctaLabel: string;
  readonly primaryText: string;
}

export interface AdsCampaignLaunchSummary {
  readonly name: string;
  readonly objectiveLine: string;
  readonly dailyBudgetLine: string;
  readonly maxSpendLine: string;
  readonly scheduleLine: string;
  readonly audienceLine: string;
  readonly destinationLine: string | null;
  readonly creativePreviewLine: string;
  readonly aiDraftedBadge: string | null;
  readonly variantsHeading: string;
  readonly variants: readonly AdsVariantPreview[];
}

export interface AdsProposalCardView {
  readonly title: string;
  readonly platformLabel: string | null;
  readonly accountLine: string | null;
  readonly amountText: string | null;
  readonly showNoLauncherWarning: boolean;
  readonly campaign: AdsCampaignLaunchSummary | null;
}

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  meta_ads: 'Meta Ads',
  google_ads: 'Google Ads',
  tiktok_ads: 'TikTok Ads',
  x_ads: 'X Ads',
  sandbox_ads: 'Sandbox',
};

export function formatAdsPlatformLabel(platform?: string | null): string | null {
  if (!platform) return null;
  return PLATFORM_LABELS[platform] ?? null;
}

export function formatAdsChangeTitle(change: AdsProposalChange['change'], t: Translate): string {
  switch (change) {
    case 'campaign_launch':
      return t('approvals.detail.adsChange.campaign_launch');
    case 'write_enable':
      return t('approvals.detail.adsChange.write_enable');
    case 'account_enable':
      return t('approvals.detail.adsChange.account_enable');
    case 'cap_set':
      return t('approvals.detail.adsChange.cap_set');
    case 'launches_unblock':
      return t('approvals.detail.adsChange.launches_unblock');
    case 'object_resume':
      return t('approvals.detail.adsChange.object_resume');
    case 'budget_raise':
      return t('approvals.detail.adsChange.budget_raise');
    case 'schedule_extend':
      return t('approvals.detail.adsChange.schedule_extend');
    default:
      return t('approvals.detail.adsChange.default');
  }
}

export function formatAdsObjectiveLabel(objective: string, t: Translate): string {
  switch (objective) {
    case 'traffic':
      return t('approvals.detail.adsObjective.traffic');
    case 'engagement':
      return t('approvals.detail.adsObjective.engagement');
    case 'messenger':
      return t('approvals.detail.adsObjective.messenger');
    default:
      return objective;
  }
}

export function formatAdsGenderLabel(gender: string, t: Translate): string {
  switch (gender) {
    case 'all':
      return t('approvals.detail.adsGender.all');
    case 'male':
      return t('approvals.detail.adsGender.male');
    case 'female':
      return t('approvals.detail.adsGender.female');
    default:
      return gender;
  }
}

export function formatAdsCtaLabel(cta: string, t: Translate): string {
  switch (cta) {
    case 'learn_more':
      return t('approvals.detail.adsCta.learn_more');
    case 'shop_now':
      return t('approvals.detail.adsCta.shop_now');
    case 'sign_up':
      return t('approvals.detail.adsCta.sign_up');
    case 'contact_us':
      return t('approvals.detail.adsCta.contact_us');
    case 'send_message':
      return t('approvals.detail.adsCta.send_message');
    case 'no_button':
      return t('approvals.detail.adsCta.no_button');
    default:
      return cta;
  }
}

function planHasCreativeMedia(plan: {
  readonly mediaFileId: string | null;
  readonly variants: ReadonlyArray<{
    readonly creativeAssetId?: string | null;
    readonly mediaFileId?: string | null;
  }>;
}): boolean {
  if (plan.variants.length === 0) return Boolean(plan.mediaFileId);
  return plan.variants.some((variant) => {
    const resolvedMedia = variant.mediaFileId === undefined ? plan.mediaFileId : variant.mediaFileId;
    return Boolean(resolvedMedia) || Boolean(variant.creativeAssetId);
  });
}

function formatCreativePreview(
  hasMedia: boolean,
  sourcePostId: string | null,
  t: Translate,
): string {
  const hasPost = Boolean(sourcePostId);
  if (hasMedia && hasPost) return t('approvals.detail.adsCreativeBoth');
  if (hasMedia) return t('approvals.detail.adsCreativeMedia');
  if (hasPost) return t('approvals.detail.adsCreativePost');
  return t('approvals.detail.adsCreativeTextOnly');
}

export function buildAdsProposalCardView(
  adsView: AdsProposalDetail | null | undefined,
  options: { locale: Locale; t: Translate },
): AdsProposalCardView | null {
  const change = adsView?.change ?? null;
  if (!change) return null;
  const { locale, t } = options;

  const platformLabel = formatAdsPlatformLabel(adsView?.platform);
  const accountLine =
    'adAccountName' in change && change.adAccountName
      ? `${t('approvals.detail.adsAccount')}: ${change.adAccountName}`
      : null;
  const amountText =
    'amount' in change ? formatMoney(change.amount, change.currency, locale) : null;
  const showNoLauncherWarning =
    change.change === 'campaign_launch' && adsView?.canLaunch === false;

  let campaign: AdsCampaignLaunchSummary | null = null;
  if (change.change === 'campaign_launch') {
    const locations = change.plan.targeting.locations
      .map((loc) => (loc.region ? `${loc.country} (${loc.region})` : loc.country))
      .join(', ');
    const genderLabel = formatAdsGenderLabel(change.plan.targeting.gender, t);
    const interestsSuffix =
      change.plan.targeting.interests.length > 0
        ? ` | ${change.plan.targeting.interests.join(', ')}`
        : '';

    campaign = {
      name: change.plan.name,
      objectiveLine: `${t('approvals.detail.adsObjective')}: ${formatAdsObjectiveLabel(change.plan.objective, t)}`,
      dailyBudgetLine: `${t('approvals.detail.adsDailyBudget')}: ${formatMoney(change.plan.dailyBudget, change.currency, locale)} (${t('approvals.detail.adsDaysCount', { days: String(change.days) })})`,
      maxSpendLine: `${t('approvals.detail.adsMaxSpend')}: ${formatMoney(change.amount, change.currency, locale)}`,
      scheduleLine: `${t('approvals.detail.adsSchedule')}: ${formatDateShort(change.plan.startOn, locale)} -> ${formatDateShort(change.plan.endOn, locale)}`,
      audienceLine: `${t('approvals.detail.adsAudience')}: ${locations} | ${change.plan.targeting.ageMin}-${change.plan.targeting.ageMax} | ${genderLabel}${interestsSuffix}`,
      destinationLine: change.plan.linkUrl
        ? `${t('approvals.detail.adsDestination')}: ${change.plan.linkUrl}`
        : null,
      creativePreviewLine: `${t('approvals.detail.adsCreative')}: ${formatCreativePreview(planHasCreativeMedia(change.plan), change.plan.sourcePostId, t)}`,
      aiDraftedBadge:
        change.origin === 'ai'
          ? t('approvals.detail.adsAiDrafted', { count: String(change.aiFields.length) })
          : null,
      variantsHeading: t('approvals.detail.adsVariants', {
        count: String(change.plan.variants.length),
      }),
      variants: change.plan.variants.map((variant, idx) => ({
        index: idx + 1,
        headline: variant.headline,
        ctaLabel: formatAdsCtaLabel(variant.callToAction, t),
        primaryText: variant.primaryText,
      })),
    };
  }

  return {
    title: formatAdsChangeTitle(change.change, t),
    platformLabel,
    accountLine,
    amountText,
    showNoLauncherWarning,
    campaign,
  };
}
