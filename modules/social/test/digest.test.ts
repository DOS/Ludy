// The weekly digest's pure parts (#1104): a queue's empty posting days, and one member's view of the week.
import { describe, expect, it } from 'vitest';
import {
  buildListeningSnippet,
  computeListeningWeeklyDigest,
  digestFor,
  emptyQueueDays,
  hasListeningDigestActivity,
  sanitizeDigestText,
  zonedToEpoch,
  type DigestListeningSummary,
  type DigestWeekData,
} from '../src/index.ts';

const HCM = 'Asia/Ho_Chi_Minh';
const at = (day: number, hour: number) => zonedToEpoch({ year: 2026, month: 10, day, hour, minute: 0 }, HCM);

describe('empty queue days (#1104)', () => {
  // Mondays, Wednesdays and Fridays at 09:00; the week of Monday 26 October 2026.
  const queue = { timeZone: HCM, slots: [1, 3, 5].map((weekday) => ({ weekday, minute: 9 * 60 })) };

  it('lists the posting days left with no post, in the queue zone', () => {
    expect(emptyQueueDays(queue, [], at(26, 8), at(26, 8) + 7 * 86_400_000 - 1)).toEqual(['2026-10-26', '2026-10-28', '2026-10-30']);
    expect(emptyQueueDays(queue, [at(28, 9)], at(26, 8), at(26, 8) + 7 * 86_400_000 - 1)).toEqual(['2026-10-26', '2026-10-30']);
    // Past slots are not counted, nor posts outside the window.
    expect(emptyQueueDays(queue, [at(23, 9)], at(26, 10), at(29, 0))).toEqual(['2026-10-28']);
  });

  it('has none for a queue whose zone is unknown', () => {
    expect(emptyQueueDays({ ...queue, timeZone: 'Mars/Olympus' }, [], at(26, 8), at(30, 0))).toEqual([]);
  });
});

describe("a member's digest (#1104)", () => {
  const A = 'a0000000-0000-7000-8000-000000000001';
  const B = 'b0000000-0000-7000-8000-000000000002';
  const data: DigestWeekData = {
    channels: new Map([
      [A, { name: 'Kênh A', provider: 'facebook' }],
      [B, { name: 'Kênh B', provider: 'threads' }],
    ]),
    published: [
      { variantId: 'v1', postId: 'p1', connectionId: A, text: 'A ít', removed: false, metrics: { reactions: 1 } },
      { variantId: 'v2', postId: 'p2', connectionId: B, text: 'B nhiều', removed: false, metrics: { reactions: 90, comments: 10, impressions: 100000 } },
      { variantId: 'v3', postId: 'p3', connectionId: A, text: 'A vừa', removed: false, metrics: { shares: 5 } },
      { variantId: 'v4', postId: 'p4', connectionId: A, text: 'A đã gỡ', removed: true, metrics: { reactions: 500 } },
      { variantId: 'v5', postId: 'p5', connectionId: A, text: 'A chưa có số', removed: false, metrics: null },
      { variantId: 'v6', postId: 'p6', connectionId: B, text: 'B khá', removed: false, metrics: { saves: 20 } },
    ],
    failures: [{ variantId: 'f1', postId: 'p7', connectionId: B, text: 'B lỗi' }],
    planned: [
      { connectionId: A, day: '2026-10-27' },
      { connectionId: B, day: '2026-10-27' },
      { connectionId: B, day: '2026-10-29' },
    ],
    days: ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01'],
    emptyDays: [{ connectionId: B, days: ['2026-10-28'] }],
  };

  it('ranks the top three still up by engagement, and counts every channel for an unlimited member', () => {
    const d = digestFor(data, null, null);
    expect(d?.last.published).toBe(6);
    expect(d?.last.top.map((t) => [t.text, t.engagement])).toEqual([
      ['B nhiều', 100],
      ['B khá', 20],
      ['A vừa', 5],
    ]);
    expect(d?.last.channels).toEqual([
      { name: 'Kênh A', provider: 'facebook', published: 4, failed: 0 },
      { name: 'Kênh B', provider: 'threads', published: 2, failed: 1 },
    ]);
    expect(d?.next.days.filter((x) => x.planned > 0)).toEqual([
      { date: '2026-10-27', planned: 2 },
      { date: '2026-10-29', planned: 1 },
    ]);
    expect(d?.next.emptyQueueDays).toEqual([{ channel: 'Kênh B', dates: ['2026-10-28'] }]);
    expect(d?.review).toBeNull();
  });

  it('leaves other channels out for a limited member', () => {
    const d = digestFor(data, new Set([A]), null);
    expect(d?.last.published).toBe(4);
    expect(d?.last.top.map((t) => t.text)).toEqual(['A vừa', 'A ít']);
    expect(d?.last.failures).toEqual({ total: 0, items: [] });
    expect(d?.next.days.reduce((n, x) => n + x.planned, 0)).toBe(1);
    expect(d?.next.emptyQueueDays).toEqual([]);
    expect(JSON.stringify(d)).not.toContain('Kênh B');
  });

  it('carries the reviews of an approver, and nothing when the member has nothing to read', () => {
    expect(digestFor(data, null, [{ postId: 'p9', text: 'Chờ duyệt' }])?.review).toEqual({ total: 1, items: [{ postId: 'p9', text: 'Chờ duyệt' }] });
    const empty: DigestWeekData = { ...data, published: [], failures: [], planned: [], emptyDays: [] };
    expect(digestFor(empty, null, null)).toBeNull();
    expect(digestFor(empty, null, [])).toBeNull();
    expect(digestFor(empty, null, [{ postId: 'p9', text: 'Chờ duyệt' }])).not.toBeNull();
    expect(digestFor(data, new Set(['c0000000-0000-7000-8000-000000000003']), null)).toBeNull();
  });

  it('attaches listening digest only when the org has weekly mentions or unresolved urgent items (#10226)', () => {
    const empty: DigestWeekData = { ...data, published: [], failures: [], planned: [], emptyDays: [] };
    const zeroListening: DigestListeningSummary = {
      total: 0,
      prevTotal: 0,
      totalDelta: 0,
      sentiment: { positive: 0, neutral: 0, negative: 0, urgent_complaint: 0, unclassified: 0 },
      negativeAndUrgent: 0,
      prevNegativeAndUrgent: 0,
      negativeDelta: 0,
      reviewCount: 0,
      avgRating: null,
      prevAvgRating: null,
      ratingDelta: null,
      unresolvedUrgentCount: 0,
      topUrgentItems: [],
      topKeywords: [],
      topPlatforms: [],
    };
    const activeListening: DigestListeningSummary = {
      ...zeroListening,
      total: 5,
      prevTotal: 2,
      totalDelta: 3,
      sentiment: { positive: 2, neutral: 1, negative: 1, urgent_complaint: 1, unclassified: 0 },
      negativeAndUrgent: 2,
      prevNegativeAndUrgent: 1,
      negativeDelta: 1,
      reviewCount: 3,
      avgRating: 3.7,
      prevAvgRating: 4.0,
      ratingDelta: -0.3,
      unresolvedUrgentCount: 1,
      topUrgentItems: [
        {
          id: 'item-1',
          platform: 'google_reviews',
          itemKind: 'review',
          authorName: 'Minh Anh',
          snippet: 'Giao hàng bị trễ hai ngày',
          rating: 1,
          sentiment: 'urgent_complaint',
          publishedAt: '2026-10-24T09:00:00.000Z',
        },
      ],
      topKeywords: [{ keyword: 'giao chậm', count: 2 }],
      topPlatforms: [{ platform: 'google_reviews', count: 3, negativeCount: 1 }],
    };

    // Zero listening items -> omitted so orgs not using Listening see zero email clutter.
    expect(hasListeningDigestActivity(null)).toBe(false);
    expect(hasListeningDigestActivity(zeroListening)).toBe(false);
    expect(digestFor({ ...data, listening: zeroListening }, null, null)?.listening).toBeNull();
    expect(digestFor({ ...empty, listening: zeroListening }, null, null)).toBeNull();

    // Active listening items -> attached and keeps the digest sendable even with no posts/reviews.
    expect(hasListeningDigestActivity(activeListening)).toBe(true);
    expect(digestFor({ ...data, listening: activeListening }, null, null)?.listening).toEqual(activeListening);
    expect(digestFor({ ...empty, listening: activeListening }, null, null)?.listening).toEqual(activeListening);

    // Unresolved urgent items carried over from earlier weeks still keep the section active.
    const carriedOver: DigestListeningSummary = { ...zeroListening, unresolvedUrgentCount: 2 };
    expect(hasListeningDigestActivity(carriedOver)).toBe(true);
    expect(digestFor({ ...empty, listening: carriedOver }, null, null)?.listening).toEqual(carriedOver);
  });
});

describe('listening weekly digest pure math & sanitization (#10226)', () => {
  it('computes week-over-week deltas, rounded star ratings, and enforces top-3 / top-5 caps', () => {
    const digest = computeListeningWeeklyDigest({
      windowStart: '2026-10-19T00:00:00.000Z',
      windowEnd: '2026-10-26T00:00:00.000Z',
      total: 10,
      prevTotal: 6,
      sentiment: { positive: 4, neutral: 2, negative: 2, urgent_complaint: 1, unclassified: 1 },
      prevNegativeAndUrgent: 5,
      reviewCount: 3,
      ratingSum: 11, // 3.666... -> 3.7
      prevReviewCount: 3,
      prevRatingSum: 11, // 3.666... -> 3.7 (delta 0, never -0)
      unresolvedUrgentCount: 4,
      topUrgentItems: Array.from({ length: 5 }, (_, i) => ({
        id: `u-${i + 1}`,
        platform: `google_reviews\r\n`,
        itemKind: 'review' as const,
        authorName: i === 0 ? 'Khách\tA\n<b>1</b>' : null,
        title: 'Đơn trễ',
        body: `Đơn trễ ${'x'.repeat(200)}`,
        rating: 1,
        sentiment: i === 0 ? ('urgent_complaint' as const) : ('negative' as const),
        publishedAt: '2026-10-25T10:00:00.000Z',
      })),
      topKeywords: Array.from({ length: 7 }, (_, i) => ({ keyword: `kw-${i + 1}\n`, count: 7 - i })),
      topPlatforms: Array.from({ length: 7 }, (_, i) => ({ platform: `plat-${i + 1}`, count: 7 - i, negativeCount: 1 })),
    });

    expect(digest.totalDelta).toBe(4);
    expect(digest.negativeAndUrgent).toBe(3);
    expect(digest.negativeDelta).toBe(-2);
    expect(digest.avgRating).toBe(3.7);
    expect(digest.prevAvgRating).toBe(3.7);
    expect(digest.ratingDelta).toBe(0);
    expect(Object.is(digest.ratingDelta, -0)).toBe(false);
    expect(digest.topUrgentItems).toHaveLength(3);
    expect(digest.topUrgentItems[0]?.platform).toBe('google_reviews');
    expect(digest.topUrgentItems[0]?.authorName).toBe('Khách A <b>1</b>');
    expect(digest.topUrgentItems[0]?.snippet.length).toBeLessThanOrEqual(140);
    expect(digest.topUrgentItems[0]?.snippet.endsWith('…')).toBe(true);
    expect(digest.topKeywords).toHaveLength(5);
    expect(digest.topKeywords[0]?.keyword).toBe('kw-1');
    expect(digest.topPlatforms).toHaveLength(5);
  });

  it('handles null ratings when either window has zero reviews and strips control chars in snippets', () => {
    const digest = computeListeningWeeklyDigest({
      windowStart: '2026-10-19T00:00:00.000Z',
      windowEnd: '2026-10-26T00:00:00.000Z',
      total: 2,
      prevTotal: 0,
      sentiment: { positive: 1, neutral: 1, negative: 0, urgent_complaint: 0, unclassified: 0 },
      prevNegativeAndUrgent: 0,
      reviewCount: 2,
      ratingSum: 9,
      prevReviewCount: 0,
      prevRatingSum: 0,
      unresolvedUrgentCount: 0,
      topUrgentItems: [],
      topKeywords: [],
      topPlatforms: [],
    });

    expect(digest.avgRating).toBe(4.5);
    expect(digest.prevAvgRating).toBeNull();
    expect(digest.ratingDelta).toBeNull();
    expect(sanitizeDigestText('line1\r\n\u0000line2\tline3')).toBe('line1 line2 line3');
    expect(buildListeningSnippet('Tiêu đề', 'Tiêu đề đầy đủ nội dung')).toBe('Tiêu đề đầy đủ nội dung');
    expect(buildListeningSnippet('Tiêu đề', 'Nội dung khác')).toBe('Tiêu đề: Nội dung khác');
  });
});
