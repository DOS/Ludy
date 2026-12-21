// SPDX-License-Identifier: AGPL-3.0-only
// Mounted React DOM tests for 1-click Social response draft from urgent listening items (#10225):
// AI-off deterministic template prefill, existing AI draft prefill (aiUsed=true), on-demand Uy proposal
// inside ProposalSurface + CoworkerAttribution with explicit apply, error fallback, and ListeningDetailSheet.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SocialListeningItem,
  SocialListeningItemGetOutput,
  SocialListeningItemTriageAiOutput,
  SocialListeningItemsSummary,
  SocialListeningItemsTrends,
  SocialListeningSource,
  SocialListeningWeeklyDigest,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const CHANNEL_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  search: {} as Record<string, unknown>,
  aiEnabled: false,
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  listeningGetResult: null as SocialListeningItemGetOutput | null,
  listeningGetError: null as Error | null,
  triageAiResult: null as SocialListeningItemTriageAiOutput | null,
  triageAiCalls: [] as Array<{ id: string }>,
  postCreateCalls: [] as Array<Record<string, unknown>>,
  items: [] as SocialListeningItem[],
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
            if (key === 'social.listening.items.get') {
              const id = String(opts.input?.id ?? '');
              return {
                queryKey: [...path, id],
                queryFn: async () => {
                  if (state.listeningGetError) throw state.listeningGetError;
                  if (!state.listeningGetResult) throw new Error('LISTENING_ITEM_NOT_FOUND');
                  return state.listeningGetResult;
                },
              };
            }
            if (key === 'social.listening.items.list') {
              return { queryKey: path, queryFn: async () => ({ items: state.items, nextCursor: null }) };
            }
            if (key === 'social.listening.items.summary') {
              const summary: SocialListeningItemsSummary = {
                openCount: state.items.length,
                urgentCount: state.items.filter((i) => i.sentiment === 'urgent_complaint').length,
                negative24h: state.items.length,
                total7d: state.items.length,
                bySentiment: {
                  unclassified: 0,
                  positive: 0,
                  neutral: 0,
                  negative: 0,
                  urgent_complaint: state.items.length,
                },
              };
              return { queryKey: path, queryFn: async () => summary };
            }
            if (key === 'social.listening.items.trends') {
              const trends: SocialListeningItemsTrends = {
                range: '30d',
                granularity: 'day',
                buckets: [],
                totals: { total: 0, positive: 0, neutral: 0, negative: 0, urgentComplaint: 0, unclassified: 0 },
                ratings: { average: null, count: 0 },
                topKeywords: [],
                topPlatforms: [],
              };
              return { queryKey: path, queryFn: async () => trends };
            }
            if (key === 'social.listening.digest.weekly') {
              const digest: SocialListeningWeeklyDigest = {
                windowStart: '2026-12-12T00:00:00.000Z',
                windowEnd: '2026-12-19T00:00:00.000Z',
                total: state.items.length,
                prevTotal: 0,
                totalDelta: state.items.length,
                sentiment: {
                  positive: 0,
                  neutral: 0,
                  negative: 0,
                  urgent_complaint: state.items.length,
                  unclassified: 0,
                },
                negativeAndUrgent: state.items.length,
                prevNegativeAndUrgent: 0,
                negativeDelta: state.items.length,
                reviewCount: state.items.length,
                avgRating: state.items.length > 0 ? 1 : null,
                prevAvgRating: null,
                ratingDelta: null,
                unresolvedUrgentCount: state.items.length,
                topUrgentItems: [],
                topKeywords: [],
                topPlatforms: [],
              };
              return { queryKey: path, queryFn: async () => digest };
            }
            if (key === 'social.listening.sources.list') {
              const sources: SocialListeningSource[] = [];
              return { queryKey: path, queryFn: async () => ({ sources }) };
            }
            if (key === 'channels.list') {
              return {
                queryKey: path,
                queryFn: async () => [
                  {
                    id: CHANNEL_ID,
                    provider: 'facebook',
                    displayName: 'Acme Coffee Page',
                    status: 'active',
                    scopes: [],
                  },
                ],
              };
            }
            if (key === 'social.channelAccess.mine') {
              return { queryKey: path, queryFn: async () => ({ limited: false, connectionIds: [] }) };
            }
            if (key === 'social.policies.list') {
              return { queryKey: path, queryFn: async () => [] };
            }
            if (key === 'social.reviewChecklist.list') {
              return { queryKey: path, queryFn: async () => ({ items: [] }) };
            }
            if (key === 'social.bannedWords.list') {
              return { queryKey: path, queryFn: async () => [] };
            }
            if (key === 'social.snippets.list') {
              return { queryKey: path, queryFn: async () => [] };
            }
            if (key === 'social.channelSets.list') {
              return { queryKey: path, queryFn: async () => [] };
            }
            if (key === 'social.queues.get') {
              return { queryKey: [...path, opts.input?.connectionId ?? ''], queryFn: async () => ({ nextFree: [], paused: false }) };
            }
            if (key === 'social.posts.aiPhotos') {
              return { queryKey: path, queryFn: async () => ({ enabled: false }) };
            }
            if (key === 'ai.meter') {
              return { queryKey: path, queryFn: async () => ({ aiOn: state.aiEnabled, state: 'none', percent: null }) };
            }
            if (key === 'chart.get') {
              return { queryKey: path, queryFn: async () => ({ agents: [] }) };
            }
            if (key === 'chart.templates') {
              return { queryKey: path, queryFn: async () => [] };
            }
            if (key === 'me.get') {
              return {
                queryKey: path,
                queryFn: async () => ({
                  userId: 'u1',
                  user: { id: 'u1', email: 'owner@acme.test', name: 'Chủ shop' },
                  orgs: [{ id: 'o1', slug: 'acme', name: 'Acme', role: state.role }],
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
    client: {
      social: {
        posts: {
          create: vi.fn(async (input: Record<string, unknown>) => {
            state.postCreateCalls.push(input);
            return { postId: '99999999-9999-4999-8999-999999999999' };
          }),
          submit: vi.fn(async () => ({})),
        },
        listening: {
          items: {
            triageAi: vi.fn(async (input: { id: string }) => {
              state.triageAiCalls.push(input);
              if (!state.triageAiResult) throw new Error('triageAi mock missing');
              return state.triageAiResult;
            }),
          },
        },
      },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    fetchFile: () => Promise.reject(new Error('not fetched')),
    fetchConversationImage: () => Promise.reject(new Error('not called')),
    uploadFiles: () => Promise.reject(new Error('not uploaded')),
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
    useBlocker: () => ({ status: 'idle', proceed: vi.fn(), reset: vi.fn() }),
    Link: ({
      children,
      to,
      params,
      search,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
      className?: string;
      [k: string]: unknown;
    }) => {
      const base = to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '');
      const entries = search
        ? Object.entries(search)
            .filter(([, v]) => v !== undefined && v !== '')
            .map(([k, v]) => [k, String(v)] as [string, string])
        : [];
      const query = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
      return createElement('a', { href: `${base}${query}`, className, ...rest }, children);
    },
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  return {
    Sheet: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      (open === false ? null : createElement('div', { 'data-mock-sheet': 'true' }, children)),
    SheetContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string }) =>
      createElement('section', { 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children, ...rest }: { children?: ReactNode }) => createElement('header', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode }) => createElement('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode }) => createElement('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode }) => createElement('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode }) => createElement('footer', rest, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SocialComposePage } = await import('../src/routes/social-post.tsx');
const { SocialListeningPage } = await import('../src/routes/social-listening.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeItem(overrides: Partial<SocialListeningItem> = {}): SocialListeningItem {
  return {
    id: ITEM_ID,
    sourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ingestChannel: 'webhook',
    sourceLabel: 'Google Maps Reviews',
    externalId: 'rev-100',
    platform: 'google_reviews',
    itemKind: 'review',
    authorName: 'Minh Khôi',
    authorHandle: '@minhkhoi',
    title: '<script>alert(1)</script> Đơn bị trễ',
    body: 'Giao hàng quá chậm, liên hệ user@example.com hoặc 0901234567 tại https://evil.test/steal',
    externalUrl: 'https://reviews.example.com/100',
    rating: 1,
    publishedAt: '2026-12-19T00:05:00.000Z',
    sentiment: 'urgent_complaint',
    triageSource: 'rules',
    matchedKeywords: ['chậm'],
    aiReason: null,
    aiReplyDraft: null,
    aiSuggestCrmFollowup: false,
    aiTriagedAt: null,
    status: 'open',
    triageNote: null,
    decidedBy: null,
    decidedAt: null,
    conversationId: null,
    partyId: null,
    taskId: null,
    tainted: true,
    actorOrigin: 'webhook',
    createdAt: '2026-12-19T00:05:00.000Z',
    updatedAt: '2026-12-19T00:05:00.000Z',
    ...overrides,
  };
}

describe('Social Listening 1-click response draft flow (#10225)', () => {
  const domHarness = createScopedDomHarness();
  let hadLocation = false;
  let prevLocation: unknown;
  let hadHistory = false;
  let prevHistory: unknown;

  beforeEach(() => {
    state.qc.clear();
    state.search = {};
    state.aiEnabled = false;
    state.role = 'owner';
    state.listeningGetResult = null;
    state.listeningGetError = null;
    state.triageAiResult = null;
    state.triageAiCalls = [];
    state.postCreateCalls = [];
    state.items = [];
    setActiveLocale('vi');
    hadLocation = 'location' in globalThis;
    prevLocation = (globalThis as Record<string, unknown>).location;
    hadHistory = 'history' in globalThis;
    prevHistory = (globalThis as Record<string, unknown>).history;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
    if (hadLocation) (globalThis as Record<string, unknown>).location = prevLocation;
    else delete (globalThis as Record<string, unknown>).location;
    if (hadHistory) (globalThis as Record<string, unknown>).history = prevHistory;
    else delete (globalThis as Record<string, unknown>).history;
  });

  async function mountNode(element: ReactNode): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    (globalThis as Record<string, unknown>).location = {
      hash: '',
      pathname: '/acme/social/new',
      search: '',
    };
    (globalThis as Record<string, unknown>).history = {
      state: null,
      replaceState: () => undefined,
    };

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>{element}</I18nProvider>
        </QueryClientProvider>,
      );
      await flushMicrotasks(12);
    });
    return container;
  }

  it('prefills deterministic AI-off template without untrusted URLs/PII, renders tainted context banner, and saves draft with aiAssisted omitted', async () => {
    const item = makeItem();
    state.aiEnabled = false;
    state.search = { listening: item.id };
    state.listeningGetResult = { item, aiStopped: false, aiBudgetSpent: false };

    const container = await mountNode(<SocialComposePage />);

    const banner = container.querySelector('[data-testid="listening-context-banner"]')!;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain('Google Maps Reviews');
    expect(banner.textContent).toContain('Minh Khôi');
    expect(banner.textContent).toContain('1/5');
    expect(banner.textContent).not.toContain('Hỏi Uy');
    expect(banner.textContent).not.toContain('Ask Uy');

    // AI is off -> no Uy trigger button, template note is visible.
    expect(container.querySelector('[data-testid="listening-composer-triage-ai"]')).toBeNull();
    expect(container.querySelector('[data-testid="listening-prefilled-template-note"]')).not.toBeNull();

    // Draft body has safe deterministic VI apology and ZERO untrusted links/emails/phones from item.
    const textarea = container.querySelector('#social-body')!;
    expect(textarea.value).toContain('Chào Minh Khôi,');
    expect(textarea.value).toContain('xin lỗi');
    expect(textarea.value).not.toContain('evil.test');
    expect(textarea.value).not.toContain('user@example.com');
    expect(textarea.value).not.toContain('0901234567');
    expect(textarea.value).not.toContain('<script>');

    // Single live channel is auto-selected; saving draft calls social.posts.create WITHOUT aiAssisted.
    const saveDraftBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === 'Lưu nháp')!;
    expect(saveDraftBtn).toBeDefined();
    await act(async () => {
      clickNode(saveDraftBtn);
      await flushMicrotasks(8);
    });

    expect(state.postCreateCalls).toHaveLength(1);
    expect(state.postCreateCalls[0]!.body).toContain('Chào Minh Khôi,');
    expect(state.postCreateCalls[0]!.aiAssisted).toBeUndefined();
  });

  it('prefills existing item.aiReplyDraft with ProposalSurface attribution and sets aiAssisted: true on save', async () => {
    const aiDraft = 'Chào anh Minh Khôi, đội ngũ rất xin lỗi về đơn hàng bị trễ và đang ưu tiên xử lý ngay ạ.';
    const item = makeItem({ aiReplyDraft: aiDraft, aiReason: 'Khiếu nại giao hàng chậm.' });
    state.aiEnabled = true;
    state.search = { listening: item.id };
    state.listeningGetResult = { item, aiStopped: false, aiBudgetSpent: false };

    const container = await mountNode(<SocialComposePage />);

    const textarea = container.querySelector('#social-body')!;
    expect(textarea.value).toBe(aiDraft);

    const aiBanner = container.querySelector('[data-testid="listening-prefilled-ai-banner"]')!;
    expect(aiBanner).not.toBeNull();
    expect(aiBanner.className).toContain('border-dashed');
    expect(aiBanner.querySelector('[data-testid="coworker-attribution"]')).not.toBeNull();
    expect(aiBanner.textContent).toContain('Uy gợi ý');

    const saveDraftBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === 'Lưu nháp')!;
    await act(async () => {
      clickNode(saveDraftBtn);
      await flushMicrotasks(8);
    });

    expect(state.postCreateCalls).toHaveLength(1);
    expect(state.postCreateCalls[0]!.body).toBe(aiDraft);
    expect(state.postCreateCalls[0]!.aiAssisted).toBe(true);
  });

  it('offers on-demand Uy suggestion in ProposalSurface + CoworkerAttribution and requires explicit Apply click before updating body and aiUsed', async () => {
    const item = makeItem({ aiReplyDraft: null });
    const uyReply = 'Chào anh Minh Khôi, shop chân thành xin lỗi và mong anh nhắn mã đơn để hỗ trợ đổi mới ngay hôm nay.';
    state.aiEnabled = true;
    state.search = { listening: item.id };
    state.listeningGetResult = { item, aiStopped: false, aiBudgetSpent: false };
    state.triageAiResult = {
      state: 'ok',
      item: { ...item, aiReplyDraft: uyReply, aiReason: 'Đánh giá 1 sao khẩn cấp.' },
      reason: 'Đánh giá 1 sao khẩn cấp.',
      suggestedReply: uyReply,
      suggestCrmFollowup: true,
    };

    const container = await mountNode(<SocialComposePage />);

    // Initially prefilled with deterministic AI-off template.
    const textarea = container.querySelector('#social-body')!;
    const initialTemplate = textarea.value;
    expect(initialTemplate).toContain('Chào Minh Khôi,');
    expect(initialTemplate).not.toBe(uyReply);

    // Click on-demand Uy suggestion trigger.
    const triggerBtn = container.querySelector('[data-testid="listening-composer-triage-ai"]')!;
    expect(triggerBtn).not.toBeNull();
    expect(triggerBtn.className).toContain('max-md:min-h-11');
    expect(triggerBtn.textContent).not.toContain('Hỏi Uy');

    await act(async () => {
      clickNode(triggerBtn);
      await flushMicrotasks(8);
    });

    expect(state.triageAiCalls).toEqual([{ id: item.id }]);

    // Proposal renders inside role="status" + ProposalSurface (dashed) + CoworkerAttribution WITHOUT overwriting textarea yet.
    const region = container.querySelector('[data-testid="listening-ai-proposal-region"]')!;
    expect(region.getAttribute('role')).toBe('status');
    const proposal = container.querySelector('[data-testid="listening-ai-proposal"]')!;
    expect(proposal).not.toBeNull();
    expect(proposal.className).toContain('border-dashed');
    expect(proposal.querySelector('[data-testid="coworker-attribution"]')).not.toBeNull();
    expect(proposal.textContent).toContain(uyReply);
    expect(container.querySelector('#social-body')!.value).toBe(initialTemplate);

    // Explicit click on Apply suggestion updates draft body and marks aiUsed=true.
    const applyBtn = container.querySelector('[data-testid="listening-apply-ai-suggestion"]')!;
    expect(applyBtn.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(applyBtn);
      await flushMicrotasks(6);
    });

    expect(container.querySelector('#social-body')!.value).toBe(uyReply);
    expect(container.querySelector('[data-testid="listening-applied-ai-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="listening-prefilled-template-note"]')).toBeNull();

    const saveDraftBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === 'Lưu nháp')!;
    await act(async () => {
      clickNode(saveDraftBtn);
      await flushMicrotasks(8);
    });

    expect(state.postCreateCalls).toHaveLength(1);
    expect(state.postCreateCalls[0]!.body).toBe(uyReply);
    expect(state.postCreateCalls[0]!.aiAssisted).toBe(true);
  });

  it('hides Uy suggestion button when aiStopped is true and handles missing/inaccessible listening item cleanly', async () => {
    const item = makeItem({ aiReplyDraft: null });
    state.aiEnabled = true;
    state.search = { listening: item.id };
    state.listeningGetResult = { item, aiStopped: true, aiBudgetSpent: false };

    const pausedContainer = await mountNode(<SocialComposePage />);
    expect(pausedContainer.querySelector('[data-testid="listening-composer-triage-ai"]')).toBeNull();
    expect(pausedContainer.querySelector('[data-testid="listening-ai-unavailable-notice"]')).not.toBeNull();
    expect(pausedContainer.querySelector('#social-body')!.value).toContain('Chào Minh Khôi,');

    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.listeningGetResult = null;
    state.listeningGetError = new Error('LISTENING_ITEM_NOT_FOUND');

    const errorContainer = await mountNode(<SocialComposePage />);
    const errBox = errorContainer.querySelector('[data-testid="listening-context-error"]')!;
    expect(errBox).not.toBeNull();
    expect(errBox.querySelector('a[href="/acme/social/listening"]')).not.toBeNull();
    // Manual composer textarea still works even when listening item fails to load.
    expect(errorContainer.querySelector('#social-body')).not.toBeNull();
  });

  it('opens ListeningDetailSheet with 1-click Draft response post link (44px target) and ProposalSurface Uy suggestion', async () => {
    const item = makeItem({ aiReplyDraft: null });
    const uyReply = 'Chào anh Minh Khôi, chúng tôi đã ghi nhận phản hồi và sẽ liên hệ hỗ trợ ngay.';
    state.aiEnabled = true;
    state.role = 'member';
    state.items = [item];
    state.triageAiResult = {
      state: 'ok',
      item: { ...item, aiReason: 'Phản hồi tiêu cực 1 sao.', aiReplyDraft: uyReply, aiSuggestCrmFollowup: true },
      reason: 'Phản hồi tiêu cực 1 sao.',
      suggestedReply: uyReply,
      suggestCrmFollowup: true,
    };

    const container = await mountNode(<SocialListeningPage />);

    // Feed card has 1-click draft response link with 44px mobile target.
    const cardLink = container.querySelector(`[data-testid="listening-draft-response-${item.id}"]`)!;
    expect(cardLink).not.toBeNull();
    expect(cardLink.getAttribute('href')).toBe(`/acme/social/new?listening=${item.id}`);
    expect(cardLink.className).toContain('max-md:min-h-11');

    // Open ListeningDetailSheet.
    const inspectBtn = container.querySelector(`[data-testid="listening-open-item-${item.id}"]`)!;
    await act(async () => {
      clickNode(inspectBtn);
      await flushMicrotasks(8);
    });

    const sheet = container.querySelector('[data-testid="listening-detail-sheet"]');
    expect(sheet).not.toBeNull();
    const sheetDraftLink = sheet!.querySelector('[data-testid="listening-detail-draft-response"]')!;
    expect(sheetDraftLink).not.toBeNull();
    expect(sheetDraftLink.getAttribute('href')).toBe(`/acme/social/new?listening=${item.id}`);
    expect(sheetDraftLink.className).toContain('max-md:min-h-11');

    // Trigger Uy triageAi inside ListeningDetailSheet -> renders inside ProposalSurface + CoworkerAttribution.
    const triageBtn = sheet!.querySelector('[data-testid="listening-triage-ai-button"]')!;
    expect(triageBtn).not.toBeNull();
    await act(async () => {
      clickNode(triageBtn);
      await flushMicrotasks(8);
    });

    const proposal = sheet!.querySelector('[data-testid="listening-detail-ai-proposal"]')!;
    expect(proposal).not.toBeNull();
    expect(proposal.className).toContain('border-dashed');
    expect(proposal.querySelector('[data-testid="coworker-attribution"]')).not.toBeNull();
    expect(proposal.textContent).toContain(uyReply);
    expect(proposal.textContent).not.toContain('Hỏi Uy');
    expect(sheet!.querySelector('[data-testid="listening-detail-use-ai-draft"]')?.getAttribute('href')).toBe(
      `/acme/social/new?listening=${item.id}`,
    );
  });
});
