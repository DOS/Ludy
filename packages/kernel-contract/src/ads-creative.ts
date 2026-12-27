// SPDX-License-Identifier: AGPL-3.0-only
// AI Creative Asset Studio contract (Wave K2, issue #13207):
// org-scoped ad visual + multi-variant copy assets, async AI/template generation requests,
// org media library listing, and safe image validation constants.
import { z } from 'zod';
import { ADS_CALLS_TO_ACTION, ADS_OBJECTIVES, ADS_PLAN_LIMITS } from './ads-campaign.ts';
import { zAdsStylePromptProfile } from './ads-style-profile.ts';
import { zId } from './schemas.ts';

export const ADS_CREATIVE_ASPECT_RATIOS = ['1:1', '4:5', '9:16', '1.91:1'] as const;
export type AdsCreativeAspectRatio = (typeof ADS_CREATIVE_ASPECT_RATIOS)[number];

export const ADS_CREATIVE_ORIGINS = ['ai', 'template', 'upload'] as const;
export type AdsCreativeOrigin = (typeof ADS_CREATIVE_ORIGINS)[number];

export const ADS_CREATIVE_STATUSES = ['draft', 'approved', 'archived'] as const;
export type AdsCreativeStatus = (typeof ADS_CREATIVE_STATUSES)[number];

export const ADS_CREATIVE_MODES = ['ai', 'template'] as const;
export type AdsCreativeMode = (typeof ADS_CREATIVE_MODES)[number];

export const ADS_CREATIVE_LIMITS = {
  briefMax: 1000,
  promptSummaryMax: 400,
  variantsMax: ADS_PLAN_LIMITS.variantsMax,
  maxImageBytes: 5 * 1024 * 1024,
  minImageDim: 256,
  maxImageDim: 4096,
} as const;

export const ADS_CREATIVE_DIMENSIONS: Readonly<Record<AdsCreativeAspectRatio, { width: number; height: number; openAiSize: string }>> = {
  '1:1': { width: 1024, height: 1024, openAiSize: '1024x1024' },
  '4:5': { width: 1024, height: 1280, openAiSize: '1024x1536' },
  '9:16': { width: 1024, height: 1792, openAiSize: '1024x1792' },
  '1.91:1': { width: 1792, height: 1024, openAiSize: '1792x1024' },
};

export const zAdsCreativeCopyVariant = z.strictObject({
  headline: z.string().trim().min(1).max(ADS_PLAN_LIMITS.headlineMax),
  primaryText: z.string().trim().min(1).max(ADS_PLAN_LIMITS.primaryTextMax),
  callToAction: z.enum(ADS_CALLS_TO_ACTION),
});
export type AdsCreativeCopyVariant = z.infer<typeof zAdsCreativeCopyVariant>;

export const zAdsCreativeAssetView = z.strictObject({
  id: zId,
  fileId: zId,
  filename: z.string(),
  contentType: z.string(),
  imageWidth: z.number().int().nullable(),
  imageHeight: z.number().int().nullable(),
  aspectRatio: z.enum(ADS_CREATIVE_ASPECT_RATIOS),
  headline: z.string(),
  primaryText: z.string(),
  cta: z.enum(ADS_CALLS_TO_ACTION),
  copyVariants: z.array(zAdsCreativeCopyVariant),
  promptSummary: z.string(),
  origin: z.enum(ADS_CREATIVE_ORIGINS),
  status: z.enum(ADS_CREATIVE_STATUSES),
  styleProfileId: zId.nullable(),
  createdBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AdsCreativeAssetView = z.infer<typeof zAdsCreativeAssetView>;

export const zAdsCreativeRequestView = z.strictObject({
  id: zId,
  objective: z.enum(ADS_OBJECTIVES),
  aspectRatio: z.enum(ADS_CREATIVE_ASPECT_RATIOS),
  mode: z.enum(ADS_CREATIVE_MODES),
  brief: z.string(),
  sourcePostId: zId.nullable(),
  styleProfileId: zId.nullable(),
  state: z.enum(['requested', 'written', 'none']),
  code: z.string().nullable(),
  assetId: zId.nullable(),
  requestedAt: z.string(),
  settledAt: z.string().nullable(),
});
export type AdsCreativeRequestView = z.infer<typeof zAdsCreativeRequestView>;

export const zAdsCreativeMediaItem = z.strictObject({
  fileId: zId,
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int(),
  imageWidth: z.number().int().nullable(),
  imageHeight: z.number().int().nullable(),
  createdAt: z.string(),
});
export type AdsCreativeMediaItem = z.infer<typeof zAdsCreativeMediaItem>;

export const zAdsCreativeGenerateRequest = z.strictObject({
  objective: z.enum(ADS_OBJECTIVES),
  aspectRatio: z.enum(ADS_CREATIVE_ASPECT_RATIOS),
  mode: z.enum(ADS_CREATIVE_MODES).default('ai'),
  brief: z.string().trim().min(1).max(ADS_CREATIVE_LIMITS.briefMax),
  sourcePostId: zId.nullable().optional(),
});
export type AdsCreativeGenerateRequest = z.infer<typeof zAdsCreativeGenerateRequest>;
export const zAdsCreativeGenerateRequestCall = zAdsCreativeGenerateRequest.extend({ idempotencyKey: zId });

export const zAdsCreativeGenerateAsked = z.strictObject({
  requestId: zId,
  state: z.literal('requested'),
});
export type AdsCreativeGenerateAsked = z.infer<typeof zAdsCreativeGenerateAsked>;

export const zAdsCreativeSaveInput = z.strictObject({
  assetId: zId.optional(),
  fileId: zId.optional(),
  aspectRatio: z.enum(ADS_CREATIVE_ASPECT_RATIOS).optional(),
  headline: z.string().trim().min(1).max(ADS_PLAN_LIMITS.headlineMax),
  primaryText: z.string().trim().min(1).max(ADS_PLAN_LIMITS.primaryTextMax),
  cta: z.enum(ADS_CALLS_TO_ACTION),
  copyVariants: z.array(zAdsCreativeCopyVariant).max(ADS_CREATIVE_LIMITS.variantsMax).optional(),
  promptSummary: z.string().trim().max(ADS_CREATIVE_LIMITS.promptSummaryMax).optional(),
  origin: z.enum(ADS_CREATIVE_ORIGINS).optional(),
  status: z.enum(['draft', 'approved']).optional(),
  styleProfileId: zId.nullable().optional(),
});
export type AdsCreativeSaveInput = z.infer<typeof zAdsCreativeSaveInput>;
export const zAdsCreativeSaveCall = zAdsCreativeSaveInput.extend({ idempotencyKey: zId });

export const zAdsCreativeArchiveCall = z.strictObject({
  assetId: zId,
  idempotencyKey: zId,
});

export const zAdsCreativeRequestSource = z.strictObject({
  requestId: zId,
  orgId: zId,
  orgName: z.string(),
  requestedBy: zId,
  objective: z.enum(ADS_OBJECTIVES),
  aspectRatio: z.enum(ADS_CREATIVE_ASPECT_RATIOS),
  mode: z.enum(ADS_CREATIVE_MODES),
  brief: z.string(),
  sourcePostId: zId.nullable(),
  styleProfileId: zId.nullable(),
  adStyle: zAdsStylePromptProfile.nullable(),
});
export type AdsCreativeRequestSource = z.infer<typeof zAdsCreativeRequestSource>;
