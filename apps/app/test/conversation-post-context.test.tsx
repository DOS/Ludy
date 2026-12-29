// SPDX-License-Identifier: AGPL-3.0-only
// Original post context helpers & card for comment threads (#13677): https-only URL validation, facebook_page fallback,
// excerpt clipping without splitting surrogate pairs, and accessible card rendering in both VI and EN.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  CONVERSATION_POST_EXCERPT_MAX,
  clipConversationPostExcerpt,
  resolveConversationPostPermalink,
  safeConversationPostPermalink,
  zConversationPostContext,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: {},
  orpc: { conversations: { key: () => ['conversations'], get: { queryOptions: () => ({ queryKey: ['get'] }) } } },
  queryClient: { invalidateQueries: () => undefined },
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
  fetchConversationImage: () => Promise.reject(new Error('not called')),
}));
vi.mock('../src/lib/auth.ts', async (original) => ({ ...(await original<typeof import('../src/lib/auth.ts')>()), getConfig: () => ({ aiEnabled: true, channels: { sandbox: false } }) }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, isError: false, isLoading: false }),
  useInfiniteQuery: () => ({ data: undefined }),
  useMutation: () => ({ mutate: () => undefined, isPending: false, error: null, reset: () => undefined }),
}));

const { ConversationPostContextCard } = await import('../src/components/conversation-inbox.tsx');

const renderCard = (
  props: Parameters<typeof ConversationPostContextCard>[0],
  locale: 'vi' | 'en' = 'vi',
) =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <ConversationPostContextCard {...props} />
    </IntlProvider>,
  );

describe('conversation postContext helpers (#13677)', () => {
  it('accepts safe https URLs and rejects unsafe schemes, credentials, and whitespace/control chars', () => {
    expect(safeConversationPostPermalink('https://www.facebook.com/page/posts/12345')).toBe(
      'https://www.facebook.com/page/posts/12345',
    );
    expect(safeConversationPostPermalink('http://www.facebook.com/page/posts/12345')).toBeNull();
    expect(safeConversationPostPermalink('javascript:alert(1)')).toBeNull();
    expect(safeConversationPostPermalink('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeConversationPostPermalink('https://user:pass@www.facebook.com/post/1')).toBeNull();
    expect(safeConversationPostPermalink('https://www.facebook.com/post 1')).toBeNull();
    expect(safeConversationPostPermalink('https://www.facebook.com/post\n1')).toBeNull();
    expect(safeConversationPostPermalink('')).toBeNull();
    expect(safeConversationPostPermalink(null)).toBeNull();
  });

  it('prefers stored canonical permalink and falls back safely for facebook_page only', () => {
    expect(
      resolveConversationPostPermalink({
        provider: 'facebook_page',
        postId: '123_456',
        storedPermalink: 'https://www.facebook.com/shop/posts/456',
      }),
    ).toBe('https://www.facebook.com/shop/posts/456');
    expect(
      resolveConversationPostPermalink({
        provider: 'facebook_page',
        postId: '123_456/extra',
        storedPermalink: 'javascript:alert(1)',
      }),
    ).toBe('https://www.facebook.com/123_456%2Fextra');
    expect(
      resolveConversationPostPermalink({
        provider: 'instagram',
        postId: 'ig-123',
        storedPermalink: null,
      }),
    ).toBeNull();
    expect(
      resolveConversationPostPermalink({
        provider: 'facebook_page',
        postId: '   ',
        storedPermalink: null,
      }),
    ).toBeNull();
  });

  it('clips post excerpts cleanly without splitting surrogate pairs or exceeding UTF-16 max', () => {
    expect(clipConversationPostExcerpt('  Áo thun   cotton\n\nform rộng  ')).toBe('Áo thun cotton form rộng');
    expect(clipConversationPostExcerpt('   ')).toBeUndefined();
    const emojiHeavy = '🔥'.repeat(CONVERSATION_POST_EXCERPT_MAX);
    const clipped = clipConversationPostExcerpt(emojiHeavy);
    expect(clipped).toBeDefined();
    expect(clipped!.length).toBeLessThanOrEqual(CONVERSATION_POST_EXCERPT_MAX);
    expect(clipped!.length % 2).toBe(0);
  });

  it('rejects non-https permalink in zConversationPostContext schema', () => {
    expect(
      zConversationPostContext.safeParse({
        excerpt: 'Sale cuối tuần',
        permalink: 'https://www.facebook.com/shop/posts/1',
      }).success,
    ).toBe(true);
    expect(
      zConversationPostContext.safeParse({
        permalink: 'javascript:alert(1)',
      }).success,
    ).toBe(false);
  });
});

describe('ConversationPostContextCard (#13677)', () => {
  it('renders excerpt and safe target=_blank rel="noopener noreferrer" link in Vietnamese', () => {
    const html = renderCard({
      provider: 'facebook_page',
      postId: '123_456',
      postContext: {
        excerpt: 'Áo thun cotton 100% form rộng cho mùa hè',
        permalink: 'https://www.facebook.com/shop/posts/456',
      },
    });
    expect(html).toContain('data-testid="conversation-post-context"');
    expect(html).toContain('Bài viết gốc');
    expect(html).toContain('Áo thun cotton 100% form rộng cho mùa hè');
    expect(html).toContain('href="https://www.facebook.com/shop/posts/456"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('Mở bài viết gốc ↗');
    expect(html).toContain('max-sm:min-h-11');
  });

  it('falls back to facebook.com link and hint when post was published outside Ludy with no excerpt', () => {
    const html = renderCard({
      provider: 'facebook_page',
      postId: '123_789',
      postContext: null,
    });
    expect(html).toContain('data-testid="conversation-post-external-hint"');
    expect(html).toContain('href="https://www.facebook.com/123_789"');
    expect(html).not.toContain('data-testid="conversation-post-excerpt"');
  });

  it('renders English copy and refuses unsafe javascript: permalink when no fallback exists', () => {
    const enHtml = renderCard(
      {
        provider: 'instagram',
        postId: 'ig-1',
        postContext: { excerpt: 'Summer launch caption', permalink: 'https://www.instagram.com/p/abc/' },
      },
      'en',
    );
    expect(enHtml).toContain('Original post');
    expect(enHtml).toContain('Open original post ↗');
    expect(enHtml).toContain('Summer launch caption');

    const unsafeOnly = renderCard({
      provider: 'instagram',
      postId: 'ig-1',
      postContext: { permalink: 'javascript:alert(1)' },
    });
    expect(unsafeOnly).toBe('');
  });
});
