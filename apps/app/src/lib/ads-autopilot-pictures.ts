// SPDX-License-Identifier: AGPL-3.0-only
// Creative Studio pictures on the ad texts of an autopilot draft (#13638, plan docs/plan/ads-autopilot.md Slice 2). The match is a plain word
// comparison, never a model call, so it works with AI off. It is on purpose hard to satisfy: a missing picture costs one click, the wrong one
// (coffee on a shoe ad) could reach the approver.
import type { AdsAdVariant, AdsCreativeAssetView } from '@ludy/kernel-contract';

// Vietnamese words are often two syllables, each counted here: two shared ones can be a single word ("chống nắng" on a shirt and on a sunscreen).
const MIN_SHARED_WORDS = 3;
const MIN_SHARED_PART = 0.6;

// Words that say nothing about what is sold: two unrelated offers share them all the time ("giảm giá 20% cuối tuần").
const COMMON_WORDS = new Set(
  (
    'và cho của với các những trong tại từ là có một này khi để đến theo cùng hoặc giảm giá khuyến mãi ưu đãi miễn phí giao nhanh ngày tuần tháng năm cuối đầu ' +
    'mới mua bán đặt hàng hôm nay ngay sản phẩm dịch vụ khách chỉ còn chất lượng uy tín toàn quốc ' +
    // The studio's own prefix on a template picture ("Mẫu chuẩn (1:1): ...").
    'mẫu chuẩn ' +
    'the a an and for of with to in on at by from your our you we is are free sale off new buy now today shop delivery discount offer deal best quality product service'
  ).split(' '),
);

function wordsOf(text: string): Set<string> {
  const words = text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter((w) => !COMMON_WORDS.has(w) && !/^\p{N}+$/u.test(w)));
}

/** How much of the picture's own description the brief also says, from 0 (no match) to 1. */
export function pictureMatch(brief: string, asset: Pick<AdsCreativeAssetView, 'promptSummary' | 'headline'>): number {
  const described = wordsOf(asset.promptSummary.trim() === '' ? asset.headline : asset.promptSummary);
  const asked = wordsOf(brief);
  const shared = [...described].filter((w) => asked.has(w)).length;
  if (shared < MIN_SHARED_WORDS) return 0;
  const part = shared / described.size;
  return part >= MIN_SHARED_PART ? part : 0;
}

/** One picture id (or null) per ad text: only approved pictures that match the brief, the best first, taken in turn so the texts test different pictures. */
export function picturesForBrief(brief: string, assets: readonly AdsCreativeAssetView[], count: number): (string | null)[] {
  const ranked = assets
    .filter((a) => a.status === 'approved')
    .map((a) => ({ id: a.id, score: pictureMatch(brief, a) }))
    .filter((a) => a.score > 0)
    .sort((a, b) => b.score - a.score);
  return Array.from({ length: count }, (_, i) => ranked[i % ranked.length]?.id ?? null);
}

/** The picture fields of one ad text in the plan; the server refuses a file that is not the picture's own. */
export function pictureFields(asset: Pick<AdsCreativeAssetView, 'id' | 'fileId'> | null): Pick<AdsAdVariant, 'creativeAssetId' | 'mediaFileId'> {
  return asset ? { creativeAssetId: asset.id, mediaFileId: asset.fileId } : {};
}

/** Whether two lists of ad texts say the same thing. Pictures are left out: choosing one does not make a drafted text the person's own. */
export function sameAdTexts(a: readonly AdsAdVariant[] | undefined, b: readonly AdsAdVariant[] | undefined): boolean {
  const texts = (list: readonly AdsAdVariant[] | undefined) => JSON.stringify((list ?? []).map((v) => [v.headline, v.primaryText, v.callToAction]));
  return texts(a) === texts(b);
}
