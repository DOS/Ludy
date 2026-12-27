// SPDX-License-Identifier: AGPL-3.0-only
// Multi-platform campaign bundle helper (Wave K3, #13208): turns one VN SME brief (goal, link, daily budget, schedule,
// optional creativeAssetId/mediaFileId, variants) into synchronized per-account drafts across connected Meta, Google,
// TikTok (or Sandbox) ad accounts. Every write flows through `Runtime.execute()` (`ads.campaign.bundle_save`), enforces
// `adProviderCampaignRules`, and computes per-currency max-spend totals exclusively through `decimal.js`.
import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { MemberRole } from '@ludy/db';
import {
  adProviderCampaignRules,
  normalizeAdCampaignProvider,
  zAdsCampaignBundleSave,
  type AdsAdVariant,
  type AdsBundleAdaptationCode,
  type AdsCampaignBundleAdaptation,
  type AdsCampaignBundlePlan,
  type AdsCampaignBundleSaved,
  type AdsCampaignDraftView,
  type AdsCampaignPlanDraft,
  type AdWritablePlatformId,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { accountOf, saveCampaignDraft } from './campaign-draft.ts';
import { currencyDecimals } from './domain.ts';

const D = Decimal.clone({ precision: 40 });
const DRAFTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

function trimToChars(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  const trimmed = chars.slice(0, maxChars).join('').trim();
  return trimmed.length > 0 ? trimmed : chars.slice(0, maxChars).join('');
}

export function resolveBundleMediaFileId(
  mediaFileId: string | null | undefined,
  creativeAssetId: string | null | undefined,
): string | null | undefined {
  if (mediaFileId && creativeAssetId && mediaFileId.toLowerCase() !== creativeAssetId.toLowerCase()) {
    throw new DomainError('ADS_CREATIVE_CONFLICT', 422, 'creativeAssetId và mediaFileId không khớp nhau');
  }
  if (mediaFileId) return mediaFileId;
  if (creativeAssetId) return creativeAssetId;
  return mediaFileId !== undefined ? mediaFileId : creativeAssetId;
}

// Resolve either a Wave K2 `ludy_ads.ad_creative_asset.id` (active, org-owned) or a social library `ludy_kernel.file.id`
// to the underlying `mediaFileId`, refusing conflicting pairs with `ADS_CREATIVE_CONFLICT`.
export async function resolveCreativeAssetToMediaFileId(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  mediaFileId: string | null | undefined,
  creativeAssetId: string | null | undefined,
): Promise<string | null | undefined> {
  if (creativeAssetId) {
    const asset = await ctx.trx
      .selectFrom('ludy_ads.ad_creative_asset')
      .select(['id', 'file_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', creativeAssetId)
      .where('status', '<>', 'archived')
      .executeTakeFirst();
    if (asset) {
      if (mediaFileId && mediaFileId.toLowerCase() !== asset.file_id.toLowerCase()) {
        throw new DomainError('ADS_CREATIVE_CONFLICT', 422, 'creativeAssetId và mediaFileId không khớp nhau');
      }
      return asset.file_id;
    }
  }
  return resolveBundleMediaFileId(mediaFileId, creativeAssetId);
}

export interface AdaptedBundlePlan {
  readonly platform: AdWritablePlatformId;
  readonly plan: AdsCampaignPlanDraft;
  readonly adaptations: readonly AdsBundleAdaptationCode[];
}

export function adaptPlanForProvider(
  bundlePlan: AdsCampaignBundlePlan,
  provider?: string | null,
): AdaptedBundlePlan {
  const platform = normalizeAdCampaignProvider(provider);
  const rules = adProviderCampaignRules(provider);
  const { creativeAssetId, ...rest } = bundlePlan;
  const adaptations = new Set<AdsBundleAdaptationCode>();

  let objective = rest.objective;
  if (!rules.objectives.includes(objective)) {
    objective = rules.defaultObjective;
    adaptations.add('objective_mapped');
  }

  let pageConnectionId = rest.pageConnectionId;
  if (!rules.requiresFacebookPage && pageConnectionId) {
    pageConnectionId = null;
    adaptations.add('page_cleared');
  }

  let mediaFileId = resolveBundleMediaFileId(rest.mediaFileId, creativeAssetId);
  if (!rules.supportsMedia && mediaFileId) {
    mediaFileId = null;
    adaptations.add('media_cleared');
  }

  let variants: AdsAdVariant[] | undefined;
  if (rest.variants !== undefined) {
    const fallbackCta = rules.callsToAction.includes('learn_more')
      ? 'learn_more'
      : (rules.callsToAction[0] ?? 'learn_more');
    variants = rest.variants.map((variant) => {
      let callToAction = variant.callToAction;
      if (rules.platform === 'meta_ads' && objective === 'messenger' && callToAction !== 'send_message') {
        callToAction = 'send_message';
        adaptations.add('cta_mapped');
      } else if (!rules.callsToAction.includes(callToAction)) {
        callToAction = fallbackCta;
        adaptations.add('cta_mapped');
      }
      let headline = variant.headline;
      if (rules.headlineHardMax !== null && [...headline].length > rules.headlineHardMax) {
        headline = trimToChars(headline, rules.headlineHardMax);
        adaptations.add('headline_trimmed');
      }
      let primaryText = variant.primaryText;
      if (rules.primaryTextHardMax !== null && [...primaryText].length > rules.primaryTextHardMax) {
        primaryText = trimToChars(primaryText, rules.primaryTextHardMax);
        adaptations.add('primary_text_trimmed');
      }
      if (!rules.supportsMedia) {
        if (variant.creativeAssetId || variant.mediaFileId) {
          adaptations.add('media_cleared');
        }
        return { headline, primaryText, callToAction };
      }
      return {
        headline,
        primaryText,
        callToAction,
        ...(variant.creativeAssetId !== undefined ? { creativeAssetId: variant.creativeAssetId } : {}),
        ...(variant.mediaFileId !== undefined ? { mediaFileId: variant.mediaFileId } : {}),
      };
    });
  }

  const plan: AdsCampaignPlanDraft = {
    ...rest,
    objective,
    ...(pageConnectionId !== undefined ? { pageConnectionId } : {}),
    ...(mediaFileId !== undefined ? { mediaFileId } : {}),
    ...(variants !== undefined ? { variants } : {}),
  };

  return {
    platform,
    plan,
    adaptations: [...adaptations],
  };
}

export const adsCampaignBundleSave = defineCommand({
  name: 'ads.campaign.bundle_save',
  input: zAdsCampaignBundleSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: DRAFTERS,
  handler: async (ctx, input): Promise<AdsCampaignBundleSaved> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới lưu được bộ bản nháp chiến dịch');
    }
    const uniqueAccountIds = [...new Set(input.adAccountIds.map((id) => id.toLowerCase()))];
    const accounts: Array<Awaited<ReturnType<typeof accountOf>>> = [];
    for (const adAccountId of uniqueAccountIds) {
      accounts.push(await accountOf(ctx, adAccountId));
    }
    // Never copy a single dailyBudget across ad accounts with different or unknown currencies (e.g. 100,000 VND into a USD or unsynced account).
    const currencies = new Set(accounts.map((a) => a.currency).filter((c): c is string => c !== null));
    const hasMissingCurrency = accounts.some((a) => a.currency === null);
    if (currencies.size > 1 || (accounts.length > 1 && Boolean(input.plan.dailyBudget) && hasMissingCurrency)) {
      throw new DomainError(
        'ADS_BUNDLE_CURRENCY_MISMATCH',
        422,
        'Các tài khoản trong cùng một nhóm chiến dịch phải dùng chung một loại tiền tệ',
      );
    }

    const bundleId = input.bundleId?.toLowerCase() ?? randomUUID();
    const drafts: AdsCampaignDraftView[] = [];
    const adaptations: AdsCampaignBundleAdaptation[] = [];
    const totals = new Map<string, Decimal>();

    const resolvedMediaFileId = await resolveCreativeAssetToMediaFileId(ctx, input.plan.mediaFileId, input.plan.creativeAssetId);
    const normalizedPlan: AdsCampaignBundlePlan = {
      ...input.plan,
      creativeAssetId: undefined,
      ...(resolvedMediaFileId !== undefined ? { mediaFileId: resolvedMediaFileId } : {}),
    };

    for (const account of accounts) {
      const adapted = adaptPlanForProvider(normalizedPlan, account.provider);
      const saved = await saveCampaignDraft(
        ctx,
        { adAccountId: account.id, bundleId, plan: adapted.plan },
        null,
        'human',
        { skipAudit: true },
      );
      drafts.push(saved);
      adaptations.push({
        adAccountId: account.id,
        platform: adapted.platform,
        draftId: saved.id,
        adaptations: [...adapted.adaptations],
      });
      if (saved.maxSpend && saved.currency) {
        const prev = totals.get(saved.currency) ?? new D(0);
        totals.set(saved.currency, prev.plus(new D(saved.maxSpend)));
      }
    }

    const totalsByCurrency: Record<string, string> = {};
    for (const [currency, amount] of totals) {
      totalsByCurrency[currency] = amount.toFixed(currencyDecimals(currency));
    }

    // Ids, counts and currency totals only; never log creative text (plan section 3.5).
    ctx.audit({
      bundleId,
      accountCount: uniqueAccountIds.length,
      drafts: drafts.map((d) => ({
        draftId: d.id,
        adAccountId: d.adAccountId,
        objective: d.plan.objective,
        revision: d.revision,
        maxSpend: d.maxSpend,
      })),
      totalsByCurrency,
    });

    return {
      bundleId,
      drafts,
      adaptations,
      totalsByCurrency,
    };
  },
});

export const campaignBundleCommands = [adsCampaignBundleSave];
