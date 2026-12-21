// SPDX-License-Identifier: AGPL-3.0-only
// Mounted React DOM interaction tests for Social Listening sentiment trends (7d/30d/90d),
// clickable top-keyword search filtering, and collapsible BYO webhook setup presets (#10168).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SocialListeningItem,
  SocialListeningItemsSummary,
  SocialListeningItemsTrends,
  SocialListeningSource,
  SocialListeningTrendRange,
  SocialListeningWeeklyDigest,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  search: {} as Record<string, unknown>,
  aiEnabled: false,
  trendInputs: [] as Array<Record<string, unknown>>,
  listInputs: [] as Array<Record<string, unknown>>,
  trendsByRange: {} as Record<SocialListeningTrendRange, SocialListeningItemsTrends>,
  summary: {
    openCount: 3,
    urgentCount: 1,
    negative24h: 2,
    total7d: 5,
    bySentiment: {
      unclassified: 0,
      positive: 2,
      neutral: 1,
      negative: 1,
      urgent_complaint: 1,
    },
  } satisfies SocialListeningItemsSummary,
  sources: [] as SocialListeningSource[],
  items: [] as SocialListeningItem[],
  digest: {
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
  } satisfies SocialListeningWeeklyDigest,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: Record<string, unknown> } = {}) => {
            const key = path.join('.');
            if (key === 'social.listening.items.trends') {
              const input = opts.input ?? {};
              state.trendInputs.push(input);
              const range = (input.range as SocialListeningTrendRange | undefined) ?? '30d';
              return {
                queryKey: [...path, range],
                queryFn: async () => state.trendsByRange[range],
              };
            }
            if (key === 'social.listening.items.list') {
              const input = opts.input ?? {};
              state.listInputs.push(input);
              return {
                queryKey: [...path, input.query ?? ''],
                queryFn: async () => ({ items: state.items, nextCursor: null }),
              };
            }
            if (key === 'social.listening.items.summary') {
              return { queryKey: path, queryFn: async () => state.summary };
            }
            if (key === 'social.listening.digest.weekly') {
              return { queryKey: path, queryFn: async () => state.digest };
            }
            if (key === 'social.listening.sources.list') {
              return { queryKey: path, queryFn: async () => ({ sources: state.sources }) };
            }
            if (key === 'me.get') {
              return {
                queryKey: path,
                queryFn: async () => ({
                  user: { id: 'u1', email: 'owner@acme.test', name: 'Chủ shop' },
                  orgs: [{ id: 'o1', slug: 'acme', name: 'Acme', role: 'owner' }],
                }),
              };
            }
            return { queryKey: path, queryFn: async () => [] };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: async () => ({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchConversationImage: () => Promise.reject(new Error('not called')),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    aiEnabled: state.aiEnabled,
    modules: ['kernel', 'social', 'crm'],
    channels: { oauth: [], sandbox: false },
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => state.search,
    useNavigate: () => vi.fn(),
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

const { orpc } = await import('../src/lib/api.ts');
const { SocialListeningPage } = await import('../src/routes/social-listening.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function makeTrends(range: SocialListeningTrendRange, total: number, average: number | null): SocialListeningItemsTrends {
  return {
    range,
    granularity: range === '90d' ? 'week' : 'day',
    buckets: [
      {
        bucketStart: '2026-12-18T00:00:00.000Z',
        total,
        positive: Math.max(0, total - 2),
        neutral: 0,
        negative: total >= 2 ? 1 : 0,
        urgentComplaint: total >= 1 ? 1 : 0,
        unclassified: 0,
      },
    ],
    totals: {
      total,
      positive: Math.max(0, total - 2),
      neutral: 0,
      negative: total >= 2 ? 1 : 0,
      urgentComplaint: total >= 1 ? 1 : 0,
      unclassified: 0,
    },
    ratings: { average, count: average === null ? 0 : 4 },
    topKeywords: [
      { keyword: 'giao chậm', count: 3 },
      { keyword: 'đóng gói', count: 1 },
    ],
    topPlatforms: [
      { platform: 'google_reviews', count: total || 1, negativeCount: total >= 1 ? 1 : 0 },
    ],
  };
}

describe('Social Listening trends & webhook setup presets DOM interactions (#10168)', () => {
  const domHarness = createScopedDomHarness();
  let originalClipboard: Clipboard | undefined;

  beforeEach(() => {
    state.qc.clear();
    state.search = {};
    state.aiEnabled = false;
    state.trendInputs = [];
    state.listInputs = [];
    state.trendsByRange = {
      '7d': makeTrends('7d', 4, 3.2),
      '30d': makeTrends('30d', 12, 4.1),
      '90d': makeTrends('90d', 28, 4.5),
    };
    state.sources = [
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        kind: 'webhook',
        name: 'Google Maps Webhook',
        secretHint: '9f8e',
        feedUrl: null,
        connectionIds: [],
        keywords: ['giao chậm'],
        negativeKeywords: ['hỏng'],
        spikeThreshold: 3,
        enabled: true,
        paused: false,
        failures: 0,
        lastEventAt: '2026-12-19T00:00:00.000Z',
        lastCheckedAt: null,
        lastError: null,
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
    ];
    state.items = [];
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

  async function mountPage(): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    state.qc.setQueryData(['me', 'get'], {
      user: { id: 'u1', email: 'owner@acme.test', name: 'Chủ shop' },
      orgs: [{ id: 'o1', slug: 'acme', name: 'Acme', role: 'owner' }],
    });
    state.qc.setQueryData(orpc.social.listening.items.summary.queryOptions({ input: {} }).queryKey, state.summary);
    state.qc.setQueryData(orpc.social.listening.digest.weekly.queryOptions({ input: {} }).queryKey, state.digest);
    state.qc.setQueryData(orpc.social.listening.sources.list.queryOptions({ input: {} }).queryKey, { sources: state.sources });
    state.qc.setQueryData(
      orpc.social.listening.items.list.queryOptions({ input: { limit: 40 } }).queryKey,
      { items: state.items, nextCursor: null },
    );
    state.qc.setQueryData(
      orpc.social.listening.items.trends.queryOptions({ input: { range: '7d' } }).queryKey,
      state.trendsByRange['7d'],
    );
    state.qc.setQueryData(
      orpc.social.listening.items.trends.queryOptions({ input: { range: '30d' } }).queryKey,
      state.trendsByRange['30d'],
    );
    state.qc.setQueryData(
      orpc.social.listening.items.trends.queryOptions({ input: { range: '90d' } }).queryKey,
      state.trendsByRange['90d'],
    );
    state.trendInputs = [];
    state.listInputs = [];

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <SocialListeningPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    return container;
  }

  it('switches 7d/30d/90d trend ranges and updates listening search filter when clicking a top-keyword chip with AI OFF', async () => {
    const container = await mountPage();

    // Default 30d renders total=12 and rating=4.1 / 5 with AI OFF.
    expect(container.querySelector('[data-testid="listening-trends-total"]')?.textContent).toContain('12');
    expect(container.querySelector('[data-testid="listening-trends-rating"]')?.textContent).toContain('4.1 / 5');
    expect(container.querySelector('[data-testid="listening-trends-range-30d"]')?.attrs.get('aria-pressed')).toBe('true');

    // Switch to 7d.
    const btn7d = container.querySelector('[data-testid="listening-trends-range-7d"]')!;
    await act(async () => {
      clickNode(btn7d);
      await Promise.resolve();
    });
    expect(btn7d.attrs.get('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="listening-trends-total"]')?.textContent).toContain('4');
    expect(container.querySelector('[data-testid="listening-trends-rating"]')?.textContent).toContain('3.2 / 5');
    expect(state.trendInputs.some((i) => i.range === '7d')).toBe(true);

    // Switch to 90d.
    const btn90d = container.querySelector('[data-testid="listening-trends-range-90d"]')!;
    await act(async () => {
      clickNode(btn90d);
      await Promise.resolve();
    });
    expect(btn90d.attrs.get('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="listening-trends-total"]')?.textContent).toContain('28');
    expect(container.querySelector('[data-testid="listening-trends-rating"]')?.textContent).toContain('4.5 / 5');
    expect(state.trendInputs.some((i) => i.range === '90d')).toBe(true);

    // Click top-keyword chip -> fills search filter immediately and queries items.list with query='giao chậm'.
    const kwChip = container.querySelector('[data-testid="listening-keyword-chip-giao chậm"]')!;
    await act(async () => {
      clickNode(kwChip);
      await Promise.resolve();
    });
    expect(kwChip.attrs.get('aria-pressed')).toBe('true');
    const searchInput = container.querySelector('#listening-filter-query')!;
    expect(searchInput.value).toBe('giao chậm');
    expect(state.listInputs.some((i) => i.query === 'giao chậm')).toBe(true);

    // Clicking the active keyword chip again clears the search filter.
    await act(async () => {
      clickNode(kwChip);
      await Promise.resolve();
    });
    expect(kwChip.attrs.get('aria-pressed')).toBe('false');
    expect(searchInput.value).toBe('');
  });

  it('expands collapsible webhook setup presets, switches across n8n/Zapier/External Reviews/cURL, copies with status feedback, and never exposes stored secrets', async () => {
    state.search = { tab: 'sources' };
    const copiedTexts: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: vi.fn(async (text: string) => {
          copiedTexts.push(text);
        }),
      },
      configurable: true,
    });

    const container = await mountPage();

    const toggle = container.querySelector('[data-testid="listening-webhook-presets-toggle"]')!;
    expect(toggle.attrs.get('aria-expanded')).toBe('false');
    expect(toggle.attrs.get('aria-controls')).toBeUndefined();
    expect(container.querySelector('[data-testid="listening-guide-preset-code"]')).toBeNull();

    // Expand guide card.
    await act(async () => {
      clickNode(toggle);
      await Promise.resolve();
    });
    expect(toggle.attrs.get('aria-expanded')).toBe('true');
    expect(toggle.attrs.get('aria-controls')).toBe('listening-webhook-presets-body');

    // Placeholder note formats ICU parameters cleanly without failing FormatJS rich-text parsing.
    const noteEl = container.querySelector('[data-testid="listening-webhook-presets-note"]')!;
    expect(noteEl.textContent).toContain('<WEBHOOK_URL>');
    expect(noteEl.textContent).toContain('<WEBHOOK_SECRET>');
    expect(noteEl.textContent).not.toContain('placeholderNote');

    // Default tab is n8n, using safe placeholders (never stored secret), and tabs reference the live tabpanel id.
    const n8nTab = container.querySelector('[data-testid="listening-guide-preset-tab-n8n"]')!;
    const panelEl = container.querySelector('[data-testid="listening-guide-preset-panel"]')!;
    expect(panelEl.attrs.get('id')).toBeTruthy();
    expect(n8nTab.attrs.get('aria-controls')).toBe(panelEl.attrs.get('id'));
    const codeNode = () => container.querySelector('[data-testid="listening-guide-preset-code"]')!;
    expect(codeNode().textContent).toContain('n8n Code node');
    expect(codeNode().textContent).toContain('<WEBHOOK_URL>');
    expect(codeNode().textContent).toContain('<WEBHOOK_SECRET>');
    expect(codeNode().textContent).not.toContain('9f8e');

    // Switch through Zapier / Make, Google Reviews / External, and cURL tabs.
    const zapierTab = container.querySelector('[data-testid="listening-guide-preset-tab-zapier_make"]')!;
    await act(async () => {
      clickNode(zapierTab);
      await Promise.resolve();
    });
    expect(zapierTab.attrs.get('aria-selected')).toBe('true');
    expect(codeNode().textContent).toContain('Zapier Code step');

    const reviewsTab = container.querySelector('[data-testid="listening-guide-preset-tab-external_reviews"]')!;
    await act(async () => {
      clickNode(reviewsTab);
      await Promise.resolve();
    });
    expect(reviewsTab.attrs.get('aria-selected')).toBe('true');
    expect(codeNode().textContent).toContain('"items"');
    expect(codeNode().textContent).toContain('google_reviews');

    const curlTab = container.querySelector('[data-testid="listening-guide-preset-tab-curl"]')!;
    await act(async () => {
      clickNode(curlTab);
      await Promise.resolve();
    });
    expect(curlTab.attrs.get('aria-selected')).toBe('true');
    expect(codeNode().textContent).toContain('curl -X POST');
    expect(codeNode().textContent).toContain('x-ludy-signature: sha256=$SIG');

    // Click copy button -> writes active preset to clipboard and announces via role="status".
    const copyBtn = container.querySelector('[data-testid="listening-guide-preset-copy"]')!;
    await act(async () => {
      clickNode(copyBtn);
      await Promise.resolve();
    });
    expect(copiedTexts).toHaveLength(1);
    expect(copiedTexts[0]).toContain('curl -X POST');
    const statusEl = container.querySelector('[data-testid="listening-guide-preset-copy-status"]')!;
    expect(statusEl.attrs.get('role')).toBe('status');
    expect(statusEl.textContent).toContain('Đã sao chép');
  });
});
