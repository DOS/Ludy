// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM and pure formatter tests for the Weekly Sentiment & Review Digest card (#10226).
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SocialListeningWeeklyDigest } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => String(e),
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
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      className?: string;
      [k: string]: unknown;
    }) => {
      const href = to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '');
      return createElement('a', { href, className, ...rest }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SocialListeningDigestCard } = await import('../src/components/social-listening-digest-card.tsx');
const { formatWeeklyListeningDigestText, getWeeklyDigestTakeawayKey } = await import('../src/lib/social-listening.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

const POPULATED_DIGEST: SocialListeningWeeklyDigest = {
  windowStart: '2026-12-12T00:00:00.000Z',
  windowEnd: '2026-12-19T00:00:00.000Z',
  total: 14,
  prevTotal: 10,
  totalDelta: 4,
  sentiment: {
    positive: 7,
    neutral: 3,
    negative: 2,
    urgent_complaint: 2,
    unclassified: 0,
  },
  negativeAndUrgent: 4,
  prevNegativeAndUrgent: 2,
  negativeDelta: 2,
  reviewCount: 6,
  avgRating: 3.8,
  prevAvgRating: 4.2,
  ratingDelta: -0.4,
  unresolvedUrgentCount: 2,
  topUrgentItems: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      platform: 'google_reviews',
      itemKind: 'review',
      authorName: '<script>alert(1)</script> Minh Khôi',
      snippet: 'Giao hàng quá chậm và hộp bị móp',
      rating: 1,
      sentiment: 'urgent_complaint',
      publishedAt: '2026-12-18T10:00:00.000Z',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      platform: 'facebook',
      itemKind: 'owned_comment',
      authorName: 'Thu Hà',
      snippet: 'Nhắn tin chưa thấy shop phản hồi',
      rating: 2,
      sentiment: 'negative',
      publishedAt: '2026-12-17T14:30:00.000Z',
    },
  ],
  topKeywords: [
    { keyword: 'giao chậm', count: 3 },
    { keyword: 'đóng gói', count: 2 },
  ],
  topPlatforms: [
    { platform: 'google_reviews', count: 8, negativeCount: 2 },
    { platform: 'facebook', count: 6, negativeCount: 2 },
  ],
};

const EMPTY_DIGEST: SocialListeningWeeklyDigest = {
  windowStart: '2026-12-12T00:00:00.000Z',
  windowEnd: '2026-12-19T00:00:00.000Z',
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

describe('Weekly Social Listening Digest card & plain-text formatter (#10226)', () => {
  const domHarness = createScopedDomHarness();
  let originalClipboard: Clipboard | undefined;

  beforeEach(() => {
    setActiveLocale('vi');
    originalClipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
    if (typeof navigator !== 'undefined') {
      Object.defineProperty(navigator, 'clipboard', {
        value: originalClipboard,
        configurable: true,
      });
    }
  });

  async function mountCard(props: {
    digest: SocialListeningWeeklyDigest | undefined;
    isLoading?: boolean;
    error?: unknown;
    onInspectItem?: (id: string) => void;
    onSelectKeyword?: (keyword: string) => void;
    activeKeyword?: string;
  }): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <I18nProvider>
          <SocialListeningDigestCard
            slug="acme"
            digest={props.digest}
            isLoading={props.isLoading ?? false}
            error={props.error ?? null}
            isFetching={false}
            onRetry={vi.fn()}
            onInspectItem={props.onInspectItem ?? vi.fn()}
            onSelectKeyword={props.onSelectKeyword}
            activeKeyword={props.activeKeyword}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
    });
    return container;
  }

  it('renders populated digest metrics, deltas, top urgent items, copy action, inspect callback, and notifications link', async () => {
    const inspectedIds: string[] = [];
    const selectedKeywords: string[] = [];
    const copiedTexts: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: vi.fn(async (text: string) => {
          copiedTexts.push(text);
        }),
      },
      configurable: true,
    });

    const container = await mountCard({
      digest: POPULATED_DIGEST,
      onInspectItem: (id) => inspectedIds.push(id),
      onSelectKeyword: (kw) => selectedKeywords.push(kw),
    });

    expect(container.querySelector('[data-testid="listening-digest-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="listening-digest-total"]')?.textContent).toBe('14');
    expect(container.querySelector('[data-testid="listening-digest-total-delta"]')?.textContent).toContain('+4');
    expect(container.querySelector('[data-testid="listening-digest-negative"]')?.textContent).toBe('4');
    expect(container.querySelector('[data-testid="listening-digest-negative-delta"]')?.textContent).toContain('+2');
    expect(container.querySelector('[data-testid="listening-digest-rating"]')?.textContent).toContain('3.8 / 5');
    expect(container.querySelector('[data-testid="listening-digest-rating-delta"]')?.textContent).toContain('-0.4');
    expect(container.querySelector('[data-testid="listening-digest-unresolved"]')?.textContent).toBe('2');

    const notifLink = container.querySelector('[data-testid="listening-digest-notifications-link"]')!;
    expect(notifLink.attrs.get('href')).toBe('/acme/social/notifications');
    expect(notifLink.attrs.get('class')).toContain('max-md:min-h-11');

    // Click top urgent item -> invokes onInspectItem with its id.
    const urgentBtn = container.querySelector('[data-testid="listening-digest-urgent-item-11111111-1111-4111-8111-111111111111"]')!;
    expect(urgentBtn.textContent).toContain('Giao hàng quá chậm và hộp bị móp');
    await act(async () => {
      clickNode(urgentBtn);
      await Promise.resolve();
    });
    expect(inspectedIds).toEqual(['11111111-1111-4111-8111-111111111111']);

    // Click keyword chip -> invokes onSelectKeyword.
    const kwBtn = container.querySelector('[data-testid="listening-digest-keyword-giao chậm"]')!;
    await act(async () => {
      clickNode(kwBtn);
      await Promise.resolve();
    });
    expect(selectedKeywords).toEqual(['giao chậm']);

    // 1-click Copy weekly summary -> writes plain-text summary and updates live status.
    const copyBtn = container.querySelector('[data-testid="listening-digest-copy-button"]')!;
    await act(async () => {
      clickNode(copyBtn);
      await Promise.resolve();
    });
    expect(copiedTexts).toHaveLength(1);
    expect(copiedTexts[0]).toContain('Tóm tắt Lắng nghe & Đánh giá tuần (12/12 - 19/12)');
    expect(copiedTexts[0]).toContain('- Tổng đề cập & đánh giá: 14 (+4 so với 7 ngày trước)');
    expect(copiedTexts[0]).toContain('- Điểm đánh giá TB: 3.8/5 (6 lượt đánh giá, -0.4 so với 7 ngày trước)');
    expect(copiedTexts[0]).not.toContain('\u2014');
    const statusEl = container.querySelector('[data-testid="listening-digest-copy-status"]')!;
    expect(statusEl.attrs.get('role')).toBe('status');
    expect(statusEl.textContent).toContain('Đã sao chép');

    // Collapse & expand updates aria-expanded and aria-controls.
    const toggle = container.querySelector('[data-testid="listening-digest-toggle"]')!;
    expect(toggle.attrs.get('aria-expanded')).toBe('true');
    expect(toggle.attrs.get('aria-controls')).toBe('listening-weekly-digest-body');
    await act(async () => {
      clickNode(toggle);
      await Promise.resolve();
    });
    expect(toggle.attrs.get('aria-expanded')).toBe('false');
    expect(toggle.attrs.get('aria-controls')).toBeUndefined();
    expect(container.querySelector('[data-testid="listening-digest-metrics"]')).toBeNull();

    // Vy-only guard: zero coworker chat UI.
    expect(container.textContent).not.toContain('Hỏi Uy');
    expect(container.textContent).not.toContain('Ask Uy');
  });

  it('renders clean empty state and hides copy button when there are no mentions or unresolved urgent items', async () => {
    const container = await mountCard({ digest: EMPTY_DIGEST });
    expect(container.querySelector('[data-testid="listening-digest-empty"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="listening-digest-copy-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="listening-digest-urgent-section"]')).toBeNull();
  });

  it('formats deterministic plain-text summaries cleanly in both VI and EN with control-char stripping', () => {
    expect(getWeeklyDigestTakeawayKey(EMPTY_DIGEST)).toBe('empty');
    expect(getWeeklyDigestTakeawayKey(POPULATED_DIGEST)).toBe('urgent');
    expect(
      getWeeklyDigestTakeawayKey({
        ...POPULATED_DIGEST,
        unresolvedUrgentCount: 0,
        negativeDelta: 0,
        ratingDelta: 0.2,
        negativeAndUrgent: 0,
      }),
    ).toBe('positive');

    const enText = formatWeeklyListeningDigestText(
      {
        ...POPULATED_DIGEST,
        topUrgentItems: [
          {
            ...POPULATED_DIGEST.topUrgentItems[0]!,
            authorName: 'Jane\r\nDoe',
            snippet: 'Broken\tpackage\nplease refund',
          },
        ],
      },
      'en',
    );
    expect(enText).toContain('Weekly Social Listening & Reviews Digest (12/12 - 19/12)');
    expect(enText).toContain('- Total mentions & reviews: 14 (+4 vs prior 7d)');
    expect(enText).toContain('- Avg rating: 3.8/5 (6 ratings, -0.4 vs prior 7d)');
    expect(enText).toContain('* [Urgent] google_reviews - Jane Doe (1/5): Broken package please refund');
    expect(enText).not.toContain('\r');
    expect(enText).not.toContain('\u2014');

    const emptyVi = formatWeeklyListeningDigestText(EMPTY_DIGEST, 'vi');
    expect(emptyVi).toContain('Chưa ghi nhận đề cập hoặc đánh giá nào trong 7 ngày qua');
  });
});
