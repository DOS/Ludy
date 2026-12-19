// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #8204 (DESIGN.md 5.6):
// 1. Post AI banner, Email AI drafts, Ideas board/suggest panel, and Rewrite/Variations all render
//    <ProposalSurface> + <CoworkerAttribution coworker="marketing"> using the org's renamed coworker.
// 2. Rewrite, text variation, and idea suggestion results announce inside an accessible role="status" region.
// 3. One canonical AI-draft vocabulary across vi.ts and en.ts (catalog guard fails on deprecated variants).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailCampaign } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const harness = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  rewriteResult: { text: 'Bản viết gọn đã sửa cho vừa kênh.', title: null as string | null },
  suggestResult: { ideas: [{ title: 'Menu cà phê thu', note: 'Nhấn mạnh ưu đãi buổi sáng cho dân văn phòng.' }] },
  aiEnabled: true,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  // The lists are seeded, and every query function here rejects ("not fetched"): seeded data stays fresh, so mounting a panel does not refetch it into an error state. The scoped DOM harness runs query
  // notifications in a microtask (#8937), so that error would otherwise reach the panel inside the first act() instead of after the assertions.
  harness.queryClient = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') {
          return (options?: Record<string, unknown>) => ({
            ...options,
            mutationFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: harness.queryClient,
    errorMessage: (e: unknown) => String(e),
    fetchFile: () => Promise.reject(new Error('not fetched')),
    fetchConversationImage: () => Promise.reject(new Error('not fetched')),
    uploadFiles: () => Promise.reject(new Error('not uploaded')),
    isStepUpRequired: () => false,
    isUnauthenticated: () => false,
    takeOrgLeftNotice: () => null,
    fetchEmailPreviewTicket: vi.fn(),
    isTrustedEmailPreviewUrl: () => true,
    client: {
      social: {
        posts: {
          rewriteWithAi: vi.fn(() => Promise.resolve(harness.rewriteResult)),
          setTextVariations: vi.fn(() => Promise.resolve({})),
        },
        ideas: {
          suggest: vi.fn(() => Promise.resolve(harness.suggestResult)),
          create: vi.fn(() => Promise.resolve({})),
          update: vi.fn(() => Promise.resolve({})),
          move: vi.fn(() => Promise.resolve({})),
        },
      },
    },
  };
});

vi.mock('../src/lib/auth.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/auth.ts')>();
  return {
    ...original,
    getConfig: () => ({
      authUrl: 'http://localhost:54321',
      authAnonKey: 'test-anon-key',
      aiEnabled: harness.aiEnabled,
    }),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'hoa-mai' }),
    useNavigate: () => vi.fn(),
    useSearch: () => ({}),
    useBlocker: () => ({ status: 'idle', proceed: vi.fn(), reset: vi.fn() }),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> }) =>
      createElement('a', { ...rest, href: to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '') }, children),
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

vi.mock('@ludy/ui/components/tooltip', async () => {
  const { cloneElement, isValidElement } = await import('react');
  return {
    TooltipProvider: ({ children }: { children?: ReactNode }) => children ?? null,
    Tooltip: ({ children }: { children?: ReactNode }) => children ?? null,
    TooltipTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) =>
      isValidElement(render) ? cloneElement(render, undefined, children) : (children ?? null),
    TooltipContent: () => null,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { PostAiBanner, AiRewrite } = await import('../src/routes/social-post.tsx');
const { IdeaCard, SuggestPanel } = await import('../src/routes/social-ideas.tsx');
const { TextVariationsCard } = await import('../src/components/social-text-variations.tsx');
const { CampaignSenderSummary, EmailCampaignsPanel } = await import('../src/components/email-campaigns-panel.tsx');

function seedRenamedMarketingCoworker(name: string) {
  harness.queryClient.setQueryData(['chart', 'templates'], [
    { key: 'social_marketer', module: 'social' },
    { key: 'bookkeeper', module: 'finance' },
  ]);
  harness.queryClient.setQueryData(['chart', 'get'], {
    agents: [{ templateKey: 'social_marketer', displayName: name, status: 'active' }],
  });
}

function seedEmailCampaignList(campaigns: EmailCampaign[]) {
  harness.queryClient.setQueryData(['email', 'marketingStatus'], {
    setting: {
      qcLabelEnabled: true,
      fourEyesEnabled: true,
      fourEyesAbove: 500,
      clickTrackingEnabled: false,
      openTrackingEnabled: false,
      warmupDailyCap: 200,
      maxDailyCap: 5000,
      monthlySendCap: null,
      apiDailySendCap: 1000,
      guardPausedAt: null,
      guardPauseReason: null,
      guardResumedAt: null,
      guardResumeReason: null,
    },
    metrics: {
      windowDays: 7,
      sentCount: 0,
      complaintCount: 0,
      hardBounceCount: 0,
      complaintRate: 0,
      hardBounceRate: 0,
      sentToday: 0,
      effectiveDailyCap: 200,
      sentThisMonth: 0,
      effectiveMonthlyCap: 10000,
      apiDailySentToday: 0,
      complaintsSupported: true,
    },
  });
  harness.queryClient.setQueryData(['email', 'audiences', { includeArchived: false }], { audiences: [] });
  harness.queryClient.setQueryData(['email', 'campaigns', {}], { campaigns });
}

function renderStatic(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={harness.queryClient}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

const sampleCampaign = (over: Partial<EmailCampaign> = {}): EmailCampaign => ({
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Bản tin mùa thu',
  topicId: '22222222-2222-4222-8222-222222222222',
  topicName: 'Khuyến mãi',
  audienceId: '33333333-3333-4333-8333-333333333333',
  audienceName: 'Khách thân thiết',
  locale: 'vi',
  fromLocalPart: 'news',
  replyTo: 'hello@shop.example',
  subject: 'Ưu đãi tháng 10',
  preheader: 'Giảm 20% cuối tuần',
  blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
  revision: 1,
  contentHash: '0'.repeat(64),
  status: 'draft',
  aiDrafted: true,
  scheduledAt: null,
  startedAt: null,
  sentAt: null,
  pausedAt: null,
  pauseReason: null,
  cancelledAt: null,
  totalRecipients: 120,
  queuedCount: 0,
  skippedCount: 0,
  createdBy: '99999999-9999-4999-8999-999999999999',
  createdAt: '2026-12-10T08:00:00.000Z',
  updatedAt: '2026-12-10T08:00:00.000Z',
  abEnabled: false,
  abSubjectB: null,
  abPreheaderB: null,
  abSplitPercent: null,
  abWaitHours: null,
  abWinnerMetric: null,
  abTestStartedAt: null,
  abWinner: null,
  abWinnerDecidedAt: null,
  abWinnerReason: null,
  utmEnabled: true,
  utmSource: null,
  utmMedium: null,
  utmCampaign: null,
  utmContent: null,
  lintIssues: [],
  ...over,
});

function flattenCatalog(tree: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.push([path, value]);
    else if (value && typeof value === 'object') out.push(...flattenCatalog(value as Record<string, unknown>, path));
  }
  return out;
}

describe('Engage AI coworker attribution and canonical vocabulary (#8204, DESIGN 5.6)', () => {
  beforeEach(() => {
    harness.queryClient.clear();
    harness.aiEnabled = true;
    seedRenamedMarketingCoworker('Mai');
  });

  afterEach(() => {
    harness.queryClient.clear();
  });

  it('renders PostAiBanner inside ProposalSurface with CoworkerAttribution using the renamed marketing coworker', () => {
    const aiDraftVi = renderStatic('vi', <PostAiBanner origin="ai" tainted proposed />);
    expect(aiDraftVi).toContain('data-testid="post-ai-banner"');
    expect(aiDraftVi).toContain('border-dashed');
    expect(aiDraftVi).toContain('data-testid="coworker-attribution"');
    expect(aiDraftVi).toContain('data-source-tag="ai"');
    expect(aiDraftVi).toContain('Mai soạn nháp');
    expect(aiDraftVi).not.toContain('Uy');

    const assistedVi = renderStatic('vi', <PostAiBanner origin="human" tainted proposed />);
    expect(assistedVi).toContain('Có nội dung do Mai viết');
    expect(assistedVi).toContain('data-testid="coworker-attribution"');
    expect(assistedVi).not.toContain('Uy');

    const approvedEn = renderStatic('en', <PostAiBanner origin="ai" tainted proposed={false} />);
    expect(approvedEn).toContain('Drafted by Mai');
    expect(approvedEn).toContain('data-testid="coworker-attribution"');
    expect(approvedEn).not.toContain('border-dashed');
    expect(approvedEn).not.toContain('Uy');

    expect(renderStatic('vi', <PostAiBanner origin="human" tainted={false} />)).toBe('');
  });

  it('renders Email AI draft list cards, sender summary, and composer sheet with ProposalSurface and renamed coworker', async () => {
    const aiCamp = sampleCampaign({ aiDrafted: true, status: 'draft' });
    const humanCamp = sampleCampaign({ id: '44444444-4444-4444-8444-444444444444', name: 'Thư thủ công', aiDrafted: false });
    seedEmailCampaignList([aiCamp, humanCamp]);

    const listVi = renderStatic('vi', <EmailCampaignsPanel topics={[]} role="owner" />);
    expect(listVi).toContain('data-testid="coworker-attribution"');
    expect(listVi).toContain('data-source-tag="ai"');
    expect(listVi).toContain('border-dashed');
    expect(listVi).toContain('Mai soạn nháp');
    expect(listVi).not.toContain('Nháp AI');
    expect(listVi).not.toContain('>Uy<');

    const senderEn = renderStatic('en', <CampaignSenderSummary campaign={{ fromLocalPart: 'news', replyTo: null, aiDrafted: true }} />);
    expect(senderEn).toContain('data-testid="email-campaign-detail-ai"');
    expect(senderEn).toContain('data-testid="coworker-attribution"');
    expect(senderEn).toContain('Drafted by Mai');
    expect(senderEn).toContain('data-source-tag="ai"');
    expect(senderEn).not.toContain('Uy');

    // Open the composer for an AI-drafted campaign and verify the banner and coworker section name Mai.
    const domHarness = createScopedDomHarness();
    try {
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      setActiveLocale('vi');

      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={harness.queryClient}>
              <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
                <EmailCampaignsPanel topics={[]} role="owner" />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        await Promise.resolve();
      });

      const editBtn = container.querySelectorAll('button').find((btn) => btn.textContent.trim() === catalog('vi').email.campaigns.editButton);
      expect(editBtn).toBeDefined();

      await act(async () => {
        editBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });

      const composerBadge = container.querySelector('[data-testid="email-campaign-composer-ai-badge"]');
      expect(composerBadge?.textContent).toContain('Mai soạn nháp');

      const banner = container.querySelector('[data-testid="email-campaign-ai-tainted-banner"]');
      expect(banner).not.toBeNull();
      expect(banner?.className).toContain('border-dashed');
      expect(banner?.textContent).toContain('Mai soạn nháp');
      expect(banner?.querySelector('[data-testid="coworker-attribution"]')).not.toBeNull();
      expect(banner?.textContent).not.toContain('Uy');

      const helperSection = container.querySelector('[data-testid="email-campaign-ai-coworker"]');
      expect(helperSection?.textContent).toContain('Soạn chiến dịch cùng Mai');
      expect(helperSection?.querySelector('[data-testid="coworker-attribution"]')).not.toBeNull();
    } finally {
      await domHarness.teardownScopedDom();
    }
  });

  it('renders AI idea cards with CoworkerAttribution and announces SuggestPanel results in a role="status" live region', async () => {
    const aiIdea = {
      id: '55555555-5555-4555-8555-555555555555',
      title: 'Khuyến mãi cuối tuần',
      note: 'Tặng đồ uống cho nhóm 3 người.',
      linkUrl: null,
      media: [],
      labelIds: [],
      stage: 'new' as const,
      origin: 'ai' as const,
      postId: null,
      updatedAt: '2026-12-10T08:00:00.000Z',
    };
    const cardHtml = renderStatic('vi', <IdeaCard idea={aiIdea as never} labels={[]} canWrite />);
    expect(cardHtml).toContain('border-dashed');
    expect(cardHtml).toContain('data-testid="coworker-attribution"');
    expect(cardHtml).toContain('Mai gợi ý');
    expect(cardHtml).toContain('data-source-tag="ai"');
    expect(cardHtml).not.toContain('Uy');

    const humanCardHtml = renderStatic('vi', <IdeaCard idea={{ ...aiIdea, origin: 'human' } as never} labels={[]} canWrite />);
    expect(humanCardHtml).not.toContain('data-testid="coworker-attribution"');

    const domHarness = createScopedDomHarness();
    const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
    try {
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      setActiveLocale('vi');
      harness.queryClient.setQueryData(['channels', 'list', {}], []);
      harness.queryClient.setQueryData(['me', 'get'], { orgs: [{ slug: 'hoa-mai', role: 'owner' }] });

      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={harness.queryClient}>
              <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
                <SuggestPanel labels={[]} onClose={() => undefined} />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        await Promise.resolve();
      });

      const statusRegion = container.querySelector('[data-testid="ideas-suggest-results"]');
      expect(statusRegion?.getAttribute('role')).toBe('status');

      const textarea = container.querySelector('#ideas-suggest-theme')!;
      await act(async () => {
        valueSetter.call(textarea, 'Thực đơn mùa thu');
        textarea.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        await Promise.resolve();
      });

      const form = container.querySelector('form')!;
      await act(async () => {
        form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      expect(statusRegion?.textContent).toContain('Menu cà phê thu');
      expect(statusRegion?.textContent).toContain('Mai gợi ý');
      expect(statusRegion?.textContent).not.toContain('Uy');
      expect(statusRegion?.querySelector('[data-testid="coworker-attribution"]')).not.toBeNull();
      expect(statusRegion?.querySelector('[data-testid="ideas-suggest-surface"]')?.className).toContain('border-dashed');
    } finally {
      await domHarness.teardownScopedDom();
    }
  });

  it('announces AiRewrite and TextVariationsCard AI results in role="status" with ProposalSurface and renamed coworker', async () => {
    const domHarness = createScopedDomHarness();
    try {
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      setActiveLocale('vi');

      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={harness.queryClient}>
              <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
                <AiRewrite text="Bài gốc khá dài về ưu đãi cuối tuần." title={null} onAccept={() => undefined} />
                <TextVariationsCard
                  post={{
                    id: '66666666-6666-4666-8666-666666666666',
                    body: 'Nội dung gốc của bài đăng định kỳ.',
                    textVariations: [{ text: 'Biến thể cũ do AI viết', ai: true }],
                    textVariationNext: 0,
                  }}
                  onDone={() => undefined}
                />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        await Promise.resolve();
      });

      // 1. AiRewrite: trigger rewrite and verify live status region + ProposalSurface + renamed coworker.
      const rewriteRegion = container.querySelector('[data-testid="ai-rewrite-result"]');
      expect(rewriteRegion?.getAttribute('role')).toBe('status');

      const rewriteBtn = container.querySelectorAll('button').find((btn) => btn.textContent.includes('Nhờ Mai viết lại'));
      expect(rewriteBtn).toBeDefined();

      await act(async () => {
        rewriteBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      expect(rewriteRegion?.textContent).toContain('Bản viết gọn đã sửa cho vừa kênh.');
      expect(rewriteRegion?.textContent).toContain('Mai gợi ý');
      expect(rewriteRegion?.textContent).not.toContain('Uy');
      expect(rewriteRegion?.querySelector('[data-testid="coworker-attribution"]')).not.toBeNull();
      expect(rewriteRegion?.querySelector('[data-testid="ai-rewrite-proposal"]')?.className).toContain('border-dashed');

      // 2. TextVariationsCard: existing AI row uses ProposalSurface + CoworkerAttribution naming Mai.
      const existingAiRow = container.querySelector('[data-testid="variation-ai-row"]');
      expect(existingAiRow).not.toBeNull();
      expect(existingAiRow?.className).toContain('border-dashed');
      expect(existingAiRow?.textContent).toContain('Mai soạn nháp');
      expect(existingAiRow?.querySelector('[data-testid="coworker-attribution"]')).not.toBeNull();

      // Trigger AI variation generation and verify role="status" announcement.
      const variationsStatus = container.querySelector('[data-testid="variations-ai-status"]');
      expect(variationsStatus?.getAttribute('role')).toBe('status');

      const addAiBtn = container.querySelectorAll('button').find((btn) => btn.textContent.trim() === catalog('vi').social.variations.addAi);
      expect(addAiBtn).toBeDefined();

      await act(async () => {
        addAiBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      expect(variationsStatus?.textContent).toContain('Mai đã viết thêm biến thể 2.');
      expect(container.querySelectorAll('[data-testid="variation-ai-row"]')).toHaveLength(2);
    } finally {
      await domHarness.teardownScopedDom();
    }
  });

  it('enforces one canonical AI-draft vocabulary across vi.ts and en.ts and rejects deprecated variants', () => {
    // Canonical key set exists in both catalogs.
    expect(viMessages.proposalSurface.draftLabels).toEqual({
      draftedBy: '{name} soạn nháp',
      assistedBy: 'Có nội dung do {name} viết',
      suggestedBy: '{name} gợi ý',
    });
    expect(en.proposalSurface.draftLabels).toEqual({
      draftedBy: 'Drafted by {name}',
      assistedBy: 'Includes text by {name}',
      suggestedBy: 'Suggested by {name}',
    });

    const viEntries = flattenCatalog(viMessages as unknown as Record<string, unknown>);
    const enEntries = flattenCatalog(en as unknown as Record<string, unknown>);

    const deprecatedViExact = new Set([
      'Nháp AI (chưa gửi)',
      'Nháp AI',
      'Nháp AI (kiểm tra trước khi gửi)',
      'Nháp AI (xem lại trước khi xuất bản)',
      'AI soạn nháp',
      'AI Draft · Nháp gợi ý',
      'Có chữ do AI viết',
      'Uy (AI) soạn nháp',
      'AI soạn',
      'AI viết',
    ]);
    const deprecatedEnExact = new Set([
      'AI Draft (review before submit)',
      'AI Draft',
      'AI draft (review before publishing)',
      'Has AI text',
      'Drafted by Uy (AI)',
    ]);

    expect(viEntries.filter(([, text]) => deprecatedViExact.has(text))).toEqual([]);
    expect(viEntries.filter(([, text]) => /\bAI Draft\b/.test(text))).toEqual([]);
    expect(viEntries.filter(([, text]) => text.includes('Bài này do AI soạn'))).toEqual([]);
    expect(enEntries.filter(([, text]) => deprecatedEnExact.has(text))).toEqual([]);

    // Every aiDraftBadge key in vi.ts and en.ts uses the canonical "{coworker} soạn nháp" / "Drafted by {coworker}" pattern.
    const viBadges = viEntries.filter(([key]) => key.endsWith('.aiDraftBadge'));
    const enBadges = enEntries.filter(([key]) => key.endsWith('.aiDraftBadge'));
    expect(viBadges.length).toBeGreaterThan(0);
    expect(enBadges.length).toBe(viBadges.length);
    for (const [key, text] of viBadges) {
      expect(text, `vi ${key}`).toMatch(/^\{(finance|marketing|sales|gm)\} soạn nháp$/);
    }
    for (const [key, text] of enBadges) {
      expect(text, `en ${key}`).toMatch(/^Drafted by \{(finance|marketing|sales|gm)\}$/);
    }
  });
});
