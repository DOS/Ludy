// SPDX-License-Identifier: AGPL-3.0-only
// Pure weekly social listening sentiment & review digest aggregation helpers (#10226).
// Deterministic only: works 100% with AI off and touches no DB or network.
import type {
  SocialListeningDigestSentimentCounts,
  SocialListeningDigestUrgentItem,
  SocialListeningItemKind,
  SocialListeningSentiment,
  SocialListeningWeeklyDigest,
} from '@ludy/kernel-contract';

export const LISTENING_DIGEST_TOP_URGENT = 3;
export const LISTENING_DIGEST_TOP_KEYWORDS = 5;
export const LISTENING_DIGEST_TOP_PLATFORMS = 5;
export const LISTENING_DIGEST_SNIPPET_MAX = 140;

const CONTROL_CHARS = /\p{Cc}+/gu;
const WHITESPACE = /\s+/g;

export function roundOneDecimal(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function sanitizeDigestText(value: string, maxChars = 160): string {
  const clean = value.replace(CONTROL_CHARS, ' ').replace(WHITESPACE, ' ').trim();
  if (!clean) return '';
  const chars = [...clean];
  return chars.length > maxChars ? `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…` : clean;
}

export function buildListeningSnippet(title: string | null, body: string, maxChars = LISTENING_DIGEST_SNIPPET_MAX): string {
  const cleanTitle = title ? sanitizeDigestText(title, maxChars) : '';
  const cleanBody = sanitizeDigestText(body, maxChars * 2);
  let combined = cleanBody;
  if (cleanTitle) {
    if (!cleanBody) {
      combined = cleanTitle;
    } else if (cleanBody.toLowerCase().startsWith(cleanTitle.toLowerCase())) {
      combined = cleanBody;
    } else {
      combined = `${cleanTitle}: ${cleanBody}`;
    }
  }
  return sanitizeDigestText(combined, maxChars);
}

export interface ListeningDigestRawUrgentItem {
  id: string;
  platform: string;
  itemKind: SocialListeningItemKind;
  authorName: string | null;
  title: string | null;
  body: string;
  rating: number | null;
  sentiment: SocialListeningSentiment;
  publishedAt: string;
}

export interface ListeningDigestAggregateInput {
  windowStart: string;
  windowEnd: string;
  total: number;
  prevTotal: number;
  sentiment: SocialListeningDigestSentimentCounts;
  prevNegativeAndUrgent: number;
  reviewCount: number;
  ratingSum: number;
  prevReviewCount: number;
  prevRatingSum: number;
  unresolvedUrgentCount: number;
  topUrgentItems: readonly ListeningDigestRawUrgentItem[];
  topKeywords: readonly { keyword: string; count: number }[];
  topPlatforms: readonly { platform: string; count: number; negativeCount: number }[];
}

export function computeListeningWeeklyDigest(input: ListeningDigestAggregateInput): SocialListeningWeeklyDigest {
  const negativeAndUrgent = input.sentiment.negative + input.sentiment.urgent_complaint;
  const totalDelta = input.total - input.prevTotal;
  const negativeDelta = negativeAndUrgent - input.prevNegativeAndUrgent;
  const avgRating = input.reviewCount > 0 ? roundOneDecimal(input.ratingSum / input.reviewCount) : null;
  const prevAvgRating = input.prevReviewCount > 0 ? roundOneDecimal(input.prevRatingSum / input.prevReviewCount) : null;
  const ratingDelta = avgRating !== null && prevAvgRating !== null ? roundOneDecimal(avgRating - prevAvgRating) : null;

  const topUrgentItems: SocialListeningDigestUrgentItem[] = input.topUrgentItems
    .slice(0, LISTENING_DIGEST_TOP_URGENT)
    .map((item) => {
      const cleanAuthor = item.authorName ? sanitizeDigestText(item.authorName, 160) : '';
      return {
        id: item.id,
        platform: sanitizeDigestText(item.platform, 64) || 'unknown',
        itemKind: item.itemKind,
        authorName: cleanAuthor || null,
        snippet: buildListeningSnippet(item.title, item.body),
        rating: item.rating,
        sentiment: item.sentiment,
        publishedAt: item.publishedAt,
      };
    });

  const topKeywords = input.topKeywords
    .map((k) => ({ keyword: sanitizeDigestText(k.keyword, 80), count: k.count }))
    .filter((k) => k.keyword.length > 0 && k.count > 0)
    .slice(0, LISTENING_DIGEST_TOP_KEYWORDS);

  const topPlatforms = input.topPlatforms
    .map((p) => ({
      platform: sanitizeDigestText(p.platform, 64),
      count: p.count,
      negativeCount: p.negativeCount,
    }))
    .filter((p) => p.platform.length > 0 && p.count > 0)
    .slice(0, LISTENING_DIGEST_TOP_PLATFORMS);

  return {
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    total: input.total,
    prevTotal: input.prevTotal,
    totalDelta,
    sentiment: {
      positive: input.sentiment.positive,
      neutral: input.sentiment.neutral,
      negative: input.sentiment.negative,
      urgent_complaint: input.sentiment.urgent_complaint,
      unclassified: input.sentiment.unclassified,
    },
    negativeAndUrgent,
    prevNegativeAndUrgent: input.prevNegativeAndUrgent,
    negativeDelta,
    reviewCount: input.reviewCount,
    avgRating,
    prevAvgRating,
    ratingDelta,
    unresolvedUrgentCount: input.unresolvedUrgentCount,
    topUrgentItems,
    topKeywords,
    topPlatforms,
  };
}

export function hasListeningDigestActivity(
  digest: Pick<SocialListeningWeeklyDigest, 'total' | 'unresolvedUrgentCount'> | null | undefined,
): boolean {
  return Boolean(digest && (digest.total > 0 || digest.unresolvedUrgentCount > 0));
}
