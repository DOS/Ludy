// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Customer Support Help Center Slice 1 (#13306):
// - Pure slugification, Inbox quick-insert snippet formatting, and public fetch helpers.
// - Public Help Center SPA rendering: safe <Markdown /> escapes raw HTML/script tags, zero /$slug/* links, zero "Hỏi Dy" buttons.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { WEB_INQUIRY_CONSENT_VERSION, type HelpCenterPublicArticleResponse, type HelpCenterPublicList } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildHelpCenterEmbedSnippet,
  fetchPublicHelpArticle,
  fetchPublicHelpList,
  formatHelpArticleInboxSnippet,
  parseHelpCenterEmbedOriginsText,
  publicHelpArticlePath,
  publicHelpArticleUrl,
  publicHelpCenterEmbedUrl,
  slugifyHelpTitle,
  submitPublicHelpInquiry,
  submitPublicHelpVote,
} from '../src/lib/help-center-public.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: String,
  takeOrgLeftNotice: () => null,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string | number | undefined>;
      'data-testid'?: string;
      className?: string;
    }) => {
      const base = params
        ? Object.entries(params).reduce((acc, [k, v]) => acc.replace(`$${k}`, encodeURIComponent(v)), to)
        : to;
      const qs = search
        ? new URLSearchParams(
            Object.entries(search)
              .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
              .map(([k, v]) => [k, String(v)]),
          ).toString()
        : '';
      const href = qs ? `${base}?${qs}` : base;
      return createElement('a', { href, 'data-testid': rest['data-testid'], className: rest.className }, children);
    },
  };
});

const { PublicHelpArticleView, PublicHelpCenterView } = await import('../src/routes/public-help-center.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
    {node}
  </IntlProvider>
);

describe('Customer Support Help Center helpers (#13306)', () => {
  it('slugifies Vietnamese titles cleanly without diacritics', () => {
    expect(slugifyHelpTitle('Chính sách đổi trả & bảo hành')).toBe('chinh-sach-doi-tra-bao-hanh');
    expect(slugifyHelpTitle('Hướng dẫn thanh toán ĐT 100%')).toBe('huong-dan-thanh-toan-dt-100');
  });

  it('builds public URLs and deterministic plain-text Inbox quick-insert snippets', () => {
    expect(publicHelpArticlePath('Demo-Org', 'Chinh-Sach-Doi-Tra')).toBe('/-/help/demo-org/chinh-sach-doi-tra');
    const url = publicHelpArticleUrl('https://app.ludy.vn/', 'demo-org', 'chinh-sach-doi-tra');
    expect(url).toBe('https://app.ludy.vn/-/help/demo-org/chinh-sach-doi-tra');
    expect(formatHelpArticleInboxSnippet('Chính sách\nđổi trả', url)).toBe(
      'Chính sách đổi trả\nhttps://app.ludy.vn/-/help/demo-org/chinh-sach-doi-tra',
    );
  });

  it('handles 404, 429, and invalid slugs without leaking errors', async () => {
    const mockFetch = vi.fn(async () => new Response(null, { status: 404 }));
    expect(await fetchPublicHelpList('bad slug!', undefined, mockFetch as unknown as typeof fetch)).toEqual({
      kind: 'notFound',
    });
    expect(mockFetch).not.toHaveBeenCalled();

    expect(await fetchPublicHelpList('demo-org', 'doi tra', mockFetch as unknown as typeof fetch)).toEqual({
      kind: 'notFound',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const rateLimitedFetch = vi.fn(async () => new Response(null, { status: 429 }));
    expect(
      await fetchPublicHelpArticle('demo-org', 'chinh-sach-doi-tra', rateLimitedFetch as unknown as typeof fetch),
    ).toEqual({ kind: 'rateLimited' });
    expect(
      await submitPublicHelpVote('demo-org', 'chinh-sach-doi-tra', true, rateLimitedFetch as unknown as typeof fetch),
    ).toEqual({ kind: 'rateLimited' });
  });

  it('points the copied embed snippet at the API origin on a split deployment, else at the page origin (#13425)', async () => {
    const snippetFor = async (apiOrigin: string) => {
      vi.stubEnv('VITE_API_URL', apiOrigin);
      vi.stubGlobal('window', { location: { origin: 'https://app.example.com' } });
      vi.resetModules();
      const { helpCenterEmbedSnippet } = await import('../src/lib/help-center-public.ts');
      return helpCenterEmbedSnippet('shop-abc');
    };
    try {
      expect(await snippetFor('https://api.example.com')).toContain('src="https://api.example.com/-/help/shop-abc?embed=1"');
      expect(await snippetFor('')).toContain('src="https://app.example.com/-/help/shop-abc?embed=1"');
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('builds safe embed snippets, parses/validates HTTPS embed origins, and retries PoW challenge on inquiry submit (#13308)', async () => {
    expect(publicHelpCenterEmbedUrl('https://app.ludy.vn/', 'Shop-ABC')).toBe(
      'https://app.ludy.vn/-/help/shop-abc?embed=1',
    );
    const snippet = buildHelpCenterEmbedSnippet('https://app.ludy.vn', 'shop-abc', 'Trợ giúp "Shop" <1>');
    expect(snippet).toContain('src="https://app.ludy.vn/-/help/shop-abc?embed=1"');
    expect(snippet).toContain('title="Trợ giúp &quot;Shop&quot; &lt;1&gt;"');
    expect(snippet).not.toContain('<script');

    const parsed = parseHelpCenterEmbedOriginsText(
      'HTTPS://Shop.Example.com:443\nhttps://shop.example.com\nhttp://bad.example.com\nhttps://*.wild.com\nhttps://ok.vn/path',
    );
    expect(parsed.origins).toEqual(['https://shop.example.com']);
    expect(parsed.invalid).toEqual(['http://bad.example.com', 'https://*.wild.com', 'https://ok.vn/path']);
    expect(parsed.tooMany).toBe(false);

    // 429 CHALLENGE_REQUIRED automatically solves SHA-256 PoW and retries with challengeToken/challengeNonce in JSON body.
    let calls = 0;
    let secondBody: Record<string, unknown> | null = null;
    const powFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            code: 'CHALLENGE_REQUIRED',
            challenge: { kind: 'pow', token: 'v1.4.9999999999.aabbcc.deadbeef', difficulty: 4 },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        );
      }
      secondBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ accepted: true }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    });

    const result = await submitPublicHelpInquiry(
      'shop-abc',
      {
        name: 'Lan Anh',
        email: 'lan@example.com',
        message: 'Cần hỗ trợ đơn hàng',
        consent: true,
      },
      powFetch as unknown as typeof fetch,
    );
    expect(result).toEqual({ kind: 'ok' });
    expect(calls).toBe(2);
    expect(secondBody).not.toBeNull();
    expect(secondBody!.challengeToken).toBe('v1.4.9999999999.aabbcc.deadbeef');
    expect(typeof secondBody!.challengeNonce).toBe('string');
    expect(String(secondBody!.challengeNonce).length).toBeGreaterThan(0);
    expect(secondBody!.consentVersion).toBe(WEB_INQUIRY_CONSENT_VERSION);
  });
});

describe('Public Help Center SSR & security rendering (#13306)', () => {
  const sampleList: HelpCenterPublicList = {
    portal: {
      orgSlug: 'shop-abc',
      orgName: 'Shop ABC',
      title: 'Trung tâm trợ giúp',
      subtitle: 'Giải đáp nhanh 24/7',
      supportEmail: 'hotro@example.com',
      bookingEventTypeSlug: 'tu-van-ho-tro',
    },
    collections: [
      { slug: 'chinh-sach', title: 'Chính sách & Thanh toán', description: 'Chính sách mua hàng', position: 0 },
    ],
    articles: [
      {
        slug: 'chinh-sach-doi-tra',
        title: 'Chính sách đổi trả hàng',
        summary: 'Đổi trả trong 7 ngày',
        collectionSlug: 'chinh-sach',
        collectionTitle: 'Chính sách & Thanh toán',
        position: 0,
        helpfulYes: 12,
        helpfulNo: 1,
        publishedAt: '2026-12-27T08:00:00.000Z',
        updatedAt: '2026-12-27T08:00:00.000Z',
      },
    ],
  };

  const sampleArticle: HelpCenterPublicArticleResponse = {
    portal: sampleList.portal,
    article: {
      slug: 'chinh-sach-doi-tra',
      title: 'Chính sách đổi trả hàng',
      summary: 'Đổi trả trong 7 ngày',
      bodyMd: '## Điều kiện\n- Còn nguyên tem\n\n<script>alert("xss")</script>',
      collectionSlug: 'chinh-sach',
      collectionTitle: 'Chính sách & Thanh toán',
      helpfulYes: 12,
      helpfulNo: 1,
      publishedAt: '2026-12-27T08:00:00.000Z',
      updatedAt: '2026-12-27T08:00:00.000Z',
    },
    related: [
      { slug: 'chinh-sach-bao-hanh', title: 'Chính sách bảo hành', summary: 'Bảo hành 12 tháng' },
    ],
  };

  it('renders public list with collections, articles, support email, zero workspace links, and zero coworker chat buttons', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicHelpCenterView
          orgSlug="shop-abc"
          state={{ kind: 'ok', data: sampleList }}
          searchInput=""
          activeQuery=""
          selectedCollection={null}
          onSearchInputChange={() => undefined}
          onClearSearch={() => undefined}
          onSelectCollection={() => undefined}
        />,
      ),
    );
    expect(html).toContain('Trung tâm trợ giúp');
    expect(html).toContain('Chính sách đổi trả hàng');
    expect(html).toContain('/-/help/shop-abc/chinh-sach-doi-tra');
    expect(html).toContain('mailto:hotro@example.com');
    expect(html).toContain('/-/b/shop-abc/tu-van-ho-tro');
    expect(html).not.toContain('/shop-abc/help-center');
    expect(html).not.toContain('Hỏi Dy');
    expect(html).not.toContain('Ask Dy');
  });

  it('escapes raw HTML/script tags safely via <Markdown /> on public article page', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicHelpArticleView
          orgSlug="shop-abc"
          state={{ kind: 'ok', data: sampleArticle }}
          votedChoice={null}
          voteBusy={false}
          voteError={null}
          helpfulYesOverride={null}
          onVote={() => undefined}
        />,
      ),
    );
    expect(html).toContain('Chính sách đổi trả hàng');
    expect(html).toContain('Còn nguyên tem');
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).toContain('Chính sách bảo hành');
    expect(html).not.toContain('Hỏi Dy');
  });

  it('renders compact ?embed=1 mode with preserved ?embed=1 article links and escalation contact form (#13308)', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicHelpCenterView
          orgSlug="shop-abc"
          embed={true}
          state={{ kind: 'ok', data: sampleList }}
          searchInput=""
          activeQuery=""
          selectedCollection={null}
          onSearchInputChange={() => undefined}
          onClearSearch={() => undefined}
          onSelectCollection={() => undefined}
        />,
      ),
    );
    expect(html).toContain('data-embed="1"');
    expect(html).toContain('/-/help/shop-abc/chinh-sach-doi-tra?embed=1');
    expect(html).toContain('data-testid="public-help-inquiry-form"');
    expect(html).toContain('data-testid="public-help-inquiry-consent"');
    expect(html).not.toContain('/shop-abc/help-center');
    expect(html).not.toContain('Hỏi Dy');
    expect(html).not.toContain('Ask Dy');
  });
});
