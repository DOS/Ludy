// SPDX-License-Identifier: AGPL-3.0-only
// The org's logo on a Creative Studio picture (#14089, plan docs/plan/ads-autopilot.md Slice 2). It is the logo saved for Social posts (#834), drawn in
// the browser on a copy: no AI call, and the picture itself is never changed.
import type { AdsCreativeAssetView, AdsCreativeSaveInput } from '@ludy/kernel-contract';
import { fetchFile, uploadFiles } from './api.ts';
import type { KeyHolder } from './ads.ts';
import { ClientError } from './errors.ts';
import { drawWatermark, watermarkName, type WatermarkSettings } from './social-watermark.ts';

/** A copy already uploaded, kept so that a retry after a failed save sends neither the picture nor a second asset again. `key` is the save's idempotency key. */
export interface LogoCopy extends KeyHolder {
  fileId: string;
}

/** Uy and the templates leave the logo out. A picture from the library, a copy made here included, may already carry one. */
export const takesLogo = (asset: Pick<AdsCreativeAssetView, 'origin'>): boolean => asset.origin !== 'upload';

const notDrawn = () => new ClientError('ads.creative.logoFailed', (t) => t('ads.creative.logoFailed'));

/** Uploads a copy of the picture with the logo on it, or returns `held` when it is that same copy. */
export async function storeLogoCopy(
  asset: Pick<AdsCreativeAssetView, 'id' | 'fileId' | 'filename' | 'contentType'>,
  logo: WatermarkSettings,
  held: LogoCopy | null,
): Promise<LogoCopy> {
  const signature = JSON.stringify([asset.id, asset.fileId, logo.fileId, logo.corner, logo.scalePercent, logo.opacityPercent]);
  if (held?.signature === signature) return held;
  const [picture, mark] = await Promise.all([fetchFile(asset.fileId), fetchFile(logo.fileId)]);
  const drawn = await drawWatermark(picture, asset.contentType, mark, logo).catch(() => {
    throw notDrawn();
  });
  const file = new File([drawn.blob], watermarkName(asset.filename, drawn.type), { type: drawn.type });
  const stored = (await uploadFiles([file], 'social')).files[0];
  if (!stored) throw notDrawn();
  return { signature, key: crypto.randomUUID(), fileId: stored.fileId };
}

/** The copy as a new picture: same texts, frame and description, and a draft again, since nobody has approved it with the logo on. */
export function logoCopyInput(asset: AdsCreativeAssetView, fileId: string): AdsCreativeSaveInput {
  return {
    fileId,
    aspectRatio: asset.aspectRatio,
    headline: asset.headline,
    primaryText: asset.primaryText,
    cta: asset.cta,
    copyVariants: asset.copyVariants,
    promptSummary: asset.promptSummary,
    status: 'draft',
    styleProfileId: asset.styleProfileId,
  };
}
