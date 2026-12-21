// The weekly digest mail (#1104): what it says, in Vietnamese with the product name given, the links it builds from app
// paths only, and the merge data it refuses.
import { describe, expect, it } from 'vitest';
import { renderDigestMail } from '../src/digest-mail.ts';

const POST = '0190a3c4-0000-7000-8000-000000000001';
const OTHER = '0190a3c4-0000-7000-8000-000000000002';
const base = {
  org: 'Cửa hàng <A>',
  week: '2026-W44',
  lastWeek: { from: '2026-10-19', to: '2026-10-26' },
  thisWeek: { from: '2026-10-26', to: '2026-11-01' },
  home: '/cua-hang-a/social',
  settings: '/cua-hang-a/social/notifications',
  last: {
    published: 3,
    channels: [
      { name: 'Trang chính', provider: 'facebook', published: 2, failed: 1 },
      { name: 'Kênh phụ', provider: 'threads', published: 1, failed: 0 },
    ],
    top: [{ text: 'Khuyến mãi <b>lớn</b>', channel: 'Trang chính', engagement: 1234, path: `/cua-hang-a/social/${POST}` }],
    failures: { total: 7, items: [{ text: 'Bài lỗi', channel: 'Trang chính', path: `/cua-hang-a/social/${OTHER}` }] },
  },
  next: {
    days: [
      { date: '2026-10-26', planned: 2 },
      { date: '2026-10-27', planned: 0 },
    ],
    emptyQueueDays: [{ channel: 'Kênh phụ', dates: ['2026-10-29', '2026-10-31'] }],
  },
  review: null as null | { total: number; items: { text: string; path: string }[] },
};
const render = (payload: unknown, brand = 'Crove') =>
  renderDigestMail({
    messageId: 'm1',
    subject: 'Bản tin tuần 26/10 - 01/11 của Cửa hàng <A>',
    payload: payload as Record<string, unknown>,
    publicUrl: 'https://ludy.example/',
    brand,
    inboundAddress: null,
    execute: () => Promise.reject(new Error('not used')),
  });

describe('weekly digest mail (#1104)', () => {
  it('says what went out last week and what is planned this week, with links to the posts', async () => {
    const mail = await render(base);
    expect(mail?.subject).toBe('Bản tin tuần 26/10 - 01/11 của Cửa hàng <A>');
    const text = mail?.text ?? '';
    expect(text).toContain('Bản tin tuần của Cửa hàng <A>');
    expect(text).toContain('Tuần trước (19/10 - 26/10)');
    expect(text).toContain('Đã đăng: 3 bài');
    expect(text).toContain('- Trang chính: 2 bài đã đăng, 1 bài không thành công');
    expect(text).toContain('- Kênh phụ: 1 bài đã đăng');
    expect(text).toContain(`1. Khuyến mãi <b>lớn</b> (Trang chính, 1.234 lượt tương tác): https://ludy.example/cua-hang-a/social/${POST}`);
    expect(text).toContain('Bài đăng không thành công: 7 bài');
    expect(text).toContain('- và 6 bài khác');
    expect(text).toContain('- Thứ Hai 26/10: 2 bài');
    expect(text).toContain('- Thứ Ba 27/10: chưa có bài');
    expect(text).toContain('- Kênh phụ: Thứ Năm 29/10, Thứ Bảy 31/10');
    expect(text).toContain('Mở Crove: https://ludy.example/cua-hang-a/social');
    expect(text).toContain('Cài đặt thông báo: https://ludy.example/cua-hang-a/social/notifications');
    expect(text).not.toContain('chờ bạn duyệt');
    // The HTML escapes what members wrote.
    expect(mail?.html).toContain('Khuyến mãi &lt;b&gt;lớn&lt;/b&gt;');
    expect(mail?.html).toContain('Cửa hàng &lt;A&gt;');
    expect(mail?.html).not.toContain('<b>lớn</b>');
    expect(mail?.html).toContain(`href="https://ludy.example/cua-hang-a/social/${POST}"`);
  });

  it('names the product it was given, and lists the reviews only when there are some', async () => {
    const mail = await render({ ...base, review: { total: 2, items: [{ text: 'Chờ duyệt', path: `/cua-hang-a/social/${POST}` }] } }, 'Sổ Xanh');
    expect(mail?.text).toContain('trên Sổ Xanh');
    expect(mail?.text).toContain('Mở Sổ Xanh: ');
    expect(mail?.text).toContain('Thư này được gửi từ Sổ Xanh cho Cửa hàng <A>');
    expect(mail?.text).not.toContain('Crove');
    expect(mail?.text).toContain('Bài đang chờ bạn duyệt: 2 bài');
    expect(mail?.text).toContain(`- Chờ duyệt: https://ludy.example/cua-hang-a/social/${POST}`);
    expect(mail?.text).toContain('- và 1 bài khác');
    expect((await render({ ...base, review: { total: 0, items: [] } }))?.text).not.toContain('chờ bạn duyệt');
  });

  it('keeps a placeholder a member wrote as text', async () => {
    const mail = await render({ ...base, org: 'Tiệm {brand}', last: { ...base.last, channels: [{ name: '{org}', provider: 'x', published: 1, failed: 0 }] } });
    expect(mail?.text).toContain('Bản tin tuần của Tiệm {brand}');
    expect(mail?.text).toContain('- {org}: 1 bài đã đăng');
  });

  it('refuses links outside the org Social pages and merge data of another shape', async () => {
    const bad = [
      { ...base, home: 'https://evil.example/a/social' },
      { ...base, home: '//evil.example' },
      { ...base, settings: '/cua-hang-a/settings' },
      { ...base, last: { ...base.last, top: [{ ...base.last.top[0], path: '/cua-hang-a/social/new?next=//evil.example' }] } },
      { ...base, review: { total: 1, items: [{ text: 'x', path: `/cua-hang-a/social/${POST}/../../admin` }] } },
      { ...base, week: '2026-W54' },
      { ...base, last: { ...base.last, published: -1 } },
      { ...base, next: undefined },
      null,
    ];
    for (const payload of bad) expect(await render(payload)).toBeNull();
  });

  it('renders the listening & review digest section with escaped HTML, stripped control chars, and safe app paths (#10226)', async () => {
    const listening = {
      total: 12,
      prevTotal: 8,
      totalDelta: 4,
      sentiment: { positive: 6, neutral: 2, negative: 2, urgent_complaint: 1, unclassified: 1 },
      negativeAndUrgent: 3,
      prevNegativeAndUrgent: 5,
      negativeDelta: -2,
      reviewCount: 5,
      avgRating: 4.2,
      prevAvgRating: 3.9,
      ratingDelta: 0.3,
      unresolvedUrgentCount: 2,
      topUrgentItems: [
        {
          platform: 'google_reviews\r\nBcc:evil@example.com',
          itemKind: 'review' as const,
          authorName: '<script>alert(1)</script>\nKhách hàng',
          snippet: '<img src=x onerror=alert(1)> Giao hàng trễ\r\nvà hộp móp',
          rating: 1,
          sentiment: 'urgent_complaint' as const,
        },
      ],
      topKeywords: [{ keyword: '<b>giao chậm</b>', count: 3 }],
      topPlatforms: [{ platform: 'google_reviews', count: 7, negativeCount: 2 }],
      path: '/cua-hang-a/social/listening',
      urgentPath: '/cua-hang-a/social/listening?sentiment=urgent_complaint',
    };

    const mail = await render({ ...base, listening });
    expect(mail).not.toBeNull();
    const text = mail?.text ?? '';
    const html = mail?.html ?? '';

    expect(text).toContain('Lắng nghe & Đánh giá tuần qua');
    expect(text).toContain('Tổng đề cập & đánh giá: 12 (+4 so với tuần trước): https://ludy.example/cua-hang-a/social/listening');
    expect(text).toContain('Cảm xúc: 6 tích cực, 2 trung lập, 2 tiêu cực, 1 khẩn cấp, 1 chưa phân loại');
    expect(text).toContain('Tiêu cực & khẩn cấp: 3 (-2 so với tuần trước)');
    expect(text).toContain('Điểm đánh giá trung bình: 4,2/5 (5 lượt đánh giá, +0,3 so với tuần trước)');
    expect(text).toContain('Từ khóa nổi bật: <b>giao chậm</b> (3)');
    expect(text).toContain('Nền tảng chính: google_reviews (7)');
    expect(text).toContain('Phản hồi tiêu cực/khẩn cấp chưa xử lý: 2: https://ludy.example/cua-hang-a/social/listening?sentiment=urgent_complaint');
    // Control chars / CRLF injection flattened to single spaces in text.
    expect(text).not.toContain('\r');
    expect(text).toContain('[Khẩn cấp] google_reviews Bcc:evil@example.com - <script>alert(1)</script> Khách hàng (1/5): <img src=x onerror=alert(1)> Giao hàng trễ và hộp móp');

    // Every untrusted value is escaped in HTML and only safe Ludy app URLs appear in href.
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('<b>giao chậm</b>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;b&gt;giao chậm&lt;/b&gt;');
    expect(html).toContain('href="https://ludy.example/cua-hang-a/social/listening"');
    expect(html).toContain('href="https://ludy.example/cua-hang-a/social/listening?sentiment=urgent_complaint"');
    expect(text).not.toContain('\u2014');
    expect(html).not.toContain('\u2014');
  });

  it('omits the listening section when null or empty, and refuses tampered listening paths (#10226)', async () => {
    const withoutListening = await render(base);
    expect(withoutListening?.text).not.toContain('Lắng nghe & Đánh giá tuần qua');

    const emptyListening = await render({
      ...base,
      listening: {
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
        path: '/cua-hang-a/social/listening',
        urgentPath: '/cua-hang-a/social/listening?sentiment=urgent_complaint',
      },
    });
    expect(emptyListening?.text).not.toContain('Lắng nghe & Đánh giá tuần qua');

    const badListeningPayloads = [
      // External URL instead of safe app path
      {
        ...base,
        listening: {
          total: 1,
          prevTotal: 0,
          totalDelta: 1,
          sentiment: { positive: 1, neutral: 0, negative: 0, urgent_complaint: 0, unclassified: 0 },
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
          path: 'https://evil.example/phish',
          urgentPath: '/cua-hang-a/social/listening?sentiment=urgent_complaint',
        },
      },
      // Cross-org slug mismatch
      {
        ...base,
        listening: {
          total: 1,
          prevTotal: 0,
          totalDelta: 1,
          sentiment: { positive: 1, neutral: 0, negative: 0, urgent_complaint: 0, unclassified: 0 },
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
          path: '/other-org/social/listening',
          urgentPath: '/other-org/social/listening?sentiment=urgent_complaint',
        },
      },
    ];
    for (const payload of badListeningPayloads) {
      expect(await render(payload)).toBeNull();
    }
  });
});
