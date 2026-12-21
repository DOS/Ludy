// SPDX-License-Identifier: AGPL-3.0-only
// Public review link pinned feedback and internal client pin resolution UI (#9796):
// - Public review page (single post and plan) renders image/video pin board, numbered open pin badges, keyboard
//   fallback inputs (X/Y % and seconds), resolved feedback state, closed notice when published, XSS-safe plain text,
//   zero native-title, and zero coworker chatbot buttons;
// - Internal PostActivity + ReviewLinks display client pin markers alongside internal pins, jump-to-pin buttons,
//   old-media fallback, resolved metadata, and 1-click resolve/reopen for editors only (hidden for viewers).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const qcHolder = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcHolder.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: qcHolder.current,
    errorMessage: (e: unknown) => String(e),
    fetchFile: () => Promise.reject(new Error('not fetched')),
    uploadFiles: () => Promise.reject(new Error('not uploaded')),
  };
});

const { SocialReviewPage } = await import('../src/routes/social-review.tsx');
const { ReviewLinks } = await import('../src/components/social-review-links.tsx');
const { PostActivity } = await import('../src/components/social-activity.tsx');
const { boardMedia, clientBoardPins } = await import('../src/components/social-comment-pins.tsx');
const { publicBoardPins, uniquePublicMedia } = await import('../src/components/social-review-pin-board.tsx');

const TOKEN = 'c'.repeat(43);
const ORG = 'Sao Mai Studio';
const MEMBER = '0190f000-0000-7000-8000-000000000001';
const IMG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const VID_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OLD_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const V1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const attr = (tag: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(tag)?.[1];

function render(node: React.ReactNode, locale: 'vi' | 'en' = 'vi') {
  return renderToStaticMarkup(
    <QueryClientProvider client={qcHolder.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('public client review page pinned and resolvable comments (#9796)', () => {
  const saved = (globalThis as { window?: unknown }).window;
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = {
      location: { hash: `#${TOKEN}` },
      localStorage: { getItem: () => null, setItem: () => undefined },
    };
  });
  afterAll(() => {
    (globalThis as { window?: unknown }).window = saved;
  });
  beforeEach(() => qcHolder.current.clear());

  it('renders open numbered pins, keyboard fallbacks, resolved badges, XSS-safe text, and zero native-title', () => {
    qcHolder.current.setQueryData(['client-review', TOKEN], {
      org: ORG,
      brand: null,
      expiresAt: '2026-12-30T00:00:00.000Z',
      changed: false,
      acceptsFeedback: true,
      channels: [{ provider: 'facebook', channel: 'Fanpage', status: 'in_review', body: 'Khai trương', signature: null, title: null, linkUrl: null, mediaCount: 2 }],
      feedback: [
        {
          id: 'fb-resolved',
          name: 'Chị Hoa',
          verdict: 'comment',
          body: 'Đổi màu chữ',
          at: '2026-12-18T02:00:00.000Z',
          reply: null,
          pin: { fileId: IMG_ID, x: 0.8, y: 0.2, timestampMs: null },
          resolvedAt: '2026-12-18T03:00:00.000Z',
        },
        {
          id: 'fb-video',
          name: 'Anh Hùng',
          verdict: 'comment',
          body: 'Cắt đoạn 0:15 <b>bold</b>',
          at: '2026-12-18T01:30:00.000Z',
          reply: null,
          pin: { fileId: VID_ID, x: null, y: null, timestampMs: 15000 },
          resolvedAt: null,
        },
        {
          id: 'fb-img',
          name: 'Chị Lan',
          verdict: 'changes_requested',
          body: 'Logo nhỏ quá',
          at: '2026-12-18T01:00:00.000Z',
          reply: null,
          pin: { fileId: IMG_ID, x: 0.25, y: 0.75, timestampMs: null },
          resolvedAt: null,
        },
      ],
    });
    qcHolder.current.setQueryData(['client-review-media', TOKEN], {
      channels: [
        [
          { id: IMG_ID, type: 'image/jpeg' },
          { id: VID_ID, type: 'video/mp4' },
        ],
      ],
    });

    const htmlVi = render(<SocialReviewPage />, 'vi');
    const markers = [...htmlVi.matchAll(/<button[^>]*data-testid="public-pin-marker"[^>]*>/g)].map((m) => m[0]);
    // Image open pin renders on the image; resolved pin is hidden from markers (video track waits for metadata duration > 0).
    expect(markers).toHaveLength(1);
    expect(attr(markers[0] ?? '', 'style')).toContain('left:25%');
    expect(attr(markers[0] ?? '', 'style')).toContain('top:75%');
    expect(text(htmlVi)).toContain('Ghim góp ý trên ảnh và video');
    expect(text(htmlVi)).toContain('Chọn ghim trên ảnh này');
    expect(text(htmlVi)).toContain('Ghim tại 0:00');
    expect(text(htmlVi)).toContain('Giây');
    expect(text(htmlVi)).toContain('Ghim 1 · Logo nhỏ quá');
    expect(text(htmlVi)).toContain('Ghim 2 · 0:15 · Cắt đoạn 0:15');
    expect(text(htmlVi)).toContain('Đã xử lý');
    expect(htmlVi).toContain('data-resolved="true"');
    // XSS-safe plain text and zero native title attributes or coworker chatbot buttons.
    expect(htmlVi).not.toContain('<b>bold</b>');
    expect(htmlVi).toContain('&lt;b&gt;bold&lt;/b&gt;');
    expect(htmlVi).not.toMatch(/\btitle="/);
    expect(text(htmlVi)).not.toContain('Hỏi My');

    const htmlEn = render(<SocialReviewPage />, 'en');
    expect(text(htmlEn)).toContain('Pin feedback on images and videos');
    expect(text(htmlEn)).toContain('Pin this image');
    expect(text(htmlEn)).toContain('Pin at 0:00');
    expect(text(htmlEn)).toContain('Resolved');
  });

  it('shows closed notice and disables pinning when acceptsFeedback is false', () => {
    qcHolder.current.setQueryData(['client-review', TOKEN], {
      org: ORG,
      brand: null,
      expiresAt: '2026-12-30T00:00:00.000Z',
      changed: false,
      acceptsFeedback: false,
      channels: [{ provider: 'facebook', channel: 'Fanpage', status: 'published', body: 'Đã đăng', signature: null, title: null, linkUrl: null, mediaCount: 1 }],
      feedback: [],
    });
    qcHolder.current.setQueryData(['client-review-media', TOKEN], { channels: [[{ id: IMG_ID, type: 'image/jpeg' }]] });
    const html = render(<SocialReviewPage />, 'vi');
    expect(html).toContain('data-testid="review-closed-notice"');
    expect(text(html)).toContain('Bài đăng này đã đóng hoặc đã xuất bản và không còn nhận ý kiến mới.');
    expect(text(html)).not.toContain('Chọn ghim trên ảnh này');
  });

  it('deduplicates public media and orders open pins oldest-first', () => {
    const deduped = uniquePublicMedia([
      [{ id: IMG_ID, type: 'image/jpeg' }, { id: VID_ID, type: 'video/mp4' }],
      [{ id: IMG_ID, type: 'image/jpeg' }, { id: OLD_ID, type: 'application/pdf' }],
    ]);
    expect(deduped.map((m) => m.id)).toEqual([IMG_ID, VID_ID]);
    const pins = publicBoardPins(
      [
        { id: 'b', name: 'B', body: 'Second', at: '2026-12-18T02:00:00.000Z', pin: { fileId: VID_ID, x: null, y: null, timestampMs: 8000 }, resolvedAt: null },
        { id: 'a', name: 'A', body: 'First', at: '2026-12-18T01:00:00.000Z', pin: { fileId: IMG_ID, x: 0.1, y: 0.2, timestampMs: null }, resolvedAt: null },
        { id: 'c', name: 'C', body: 'Done', at: '2026-12-18T00:30:00.000Z', pin: { fileId: IMG_ID, x: 0.3, y: 0.3, timestampMs: null }, resolvedAt: '2026-12-18T03:00:00.000Z' },
      ],
      new Set([IMG_ID, VID_ID]),
    );
    expect(pins.map((p) => [p.key, p.n])).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
  });
});

describe('internal Social post drawer displays client pins alongside internal pins with resolve/reopen (#9796)', () => {
  beforeEach(() => {
    qcHolder.current.clear();
    qcHolder.current.setQueryData(['org', 'get'], { members: [{ userId: MEMBER, displayName: 'Minh Anh', email: 'minh@saomai.test' }] });
  });

  it('renders client pin markers on PinBoard alongside internal pins and resolve/reopen controls in ReviewLinks', () => {
    const media = boardMedia(
      [{ fileId: IMG_ID, mime: 'image/jpeg', altText: 'Banner' }],
      [{ variantId: V1, channel: 'Facebook', ownMedia: true, media: [{ fileId: VID_ID, mime: 'video/mp4', altText: null, durationMs: 30000 }] }],
    );
    const feedback = [
      {
        id: 'cf-open',
        linkId: 'link-1',
        name: 'Chị Lan',
        verdict: 'changes_requested' as const,
        body: 'Đẩy logo lên trên',
        changed: false,
        createdAt: '2026-12-18T01:00:00.000Z',
        reply: null,
        pin: { fileId: IMG_ID, mime: 'image/jpeg', filename: 'banner.jpg', x: 0.2, y: 0.3, timestampMs: null, current: true },
        resolvedAt: null,
        resolvedBy: null,
      },
      {
        id: 'cf-done',
        linkId: 'link-1',
        name: 'Anh Hùng',
        verdict: 'comment' as const,
        body: 'Cắt 2 giây đầu',
        changed: false,
        createdAt: '2026-12-18T02:00:00.000Z',
        reply: null,
        pin: { fileId: VID_ID, mime: 'video/mp4', filename: 'clip.mp4', x: null, y: null, timestampMs: 2000, current: true },
        resolvedAt: '2026-12-18T04:00:00.000Z',
        resolvedBy: MEMBER,
      },
      {
        id: 'cf-old',
        linkId: 'link-1',
        name: 'Chị Mai',
        verdict: 'comment' as const,
        body: 'Ảnh cũ hơi mờ',
        changed: false,
        createdAt: '2026-12-18T00:30:00.000Z',
        reply: null,
        pin: { fileId: OLD_ID, mime: 'image/png', filename: 'old.png', x: 0.5, y: 0.5, timestampMs: null, current: false },
        resolvedAt: null,
        resolvedBy: null,
      },
    ];
    const shown = new Set(media.map((m) => m.fileId));
    const clientPins = clientBoardPins(feedback, shown);
    expect(clientPins.map((p) => [p.commentId, p.n, p.source])).toEqual([['cf-open', 1, 'client']]);

    qcHolder.current.setQueryData(['social', 'posts', 'activity'], {
      items: [
        {
          id: 'ic-1',
          kind: 'comment',
          at: '2026-12-18T00:15:00.000Z',
          userId: MEMBER,
          name: 'Minh Anh',
          variantId: null,
          body: 'Ghi chú nội bộ',
          decision: null,
          editedAt: null,
          editable: false,
          url: null,
          code: null,
          checklist: null,
          resolvedAt: null,
          resolvedBy: null,
          resolvedByName: null,
          resolvable: true,
          pin: { fileId: IMG_ID, mime: 'image/jpeg', filename: 'banner.jpg', x: 0.7, y: 0.8, atSeconds: null, current: true },
          suggestion: null,
        },
      ],
      more: false,
    });
    const activityHtml = render(<PostActivity postId="p-1" channels={[{ variantId: V1, name: 'Facebook' }]} canWrite media={media} clientPins={clientPins} />, 'vi');
    expect(activityHtml).toContain('data-testid="pin-marker"');
    expect(activityHtml).toContain('data-testid="client-pin-marker"');
    expect(activityHtml).toContain('data-pin-source="client"');
    expect(text(activityHtml)).toContain('K1');
    expect(text(activityHtml)).toContain('Ghim khách 1 · Đẩy logo lên trên');
    expect(activityHtml).not.toMatch(/\btitle="/);

    qcHolder.current.setQueryData(['social', 'reviewLinks', 'list'], { links: [], feedback });
    const editorHtml = render(<ReviewLinks postId="p-1" canDecide canReply boardFileIds={shown} />, 'vi');
    expect(text(editorHtml)).toContain('Ghim khách 1');
    expect(text(editorHtml)).toContain('Có ghim ở 0:02, đã ẩn vì đã xử lý');
    expect(text(editorHtml)).toContain('Đã xử lý · Minh Anh ·');
    expect(text(editorHtml)).toContain('Đánh dấu đã xử lý');
    expect(text(editorHtml)).toContain('Mở lại');
    expect(editorHtml).toContain('data-testid="client-pin-old"');
    expect(text(editorHtml)).toContain('trên ảnh cũ');
    expect(editorHtml).not.toMatch(/\btitle="/);

    // Viewer sees pins and resolved info, never Resolve/Reopen buttons.
    const viewerHtml = render(<ReviewLinks postId="p-1" canDecide={false} canReply={false} boardFileIds={shown} />, 'vi');
    expect(text(viewerHtml)).toContain('Ghim khách 1');
    expect(text(viewerHtml)).toContain('Đã xử lý · Minh Anh ·');
    expect(text(viewerHtml)).not.toContain('Đánh dấu đã xử lý');
    expect(text(viewerHtml)).not.toContain('Mở lại');

    // English copy check.
    const enHtml = render(<ReviewLinks postId="p-1" canDecide canReply boardFileIds={shown} />, 'en');
    expect(text(enHtml)).toContain('Client pin 1');
    expect(text(enHtml)).toContain('Resolve');
    expect(text(enHtml)).toContain('Reopen');
  });
});
