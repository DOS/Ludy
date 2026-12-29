// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Dy AI CSKH & Sales Slice 1 Inbox UI (#13371):
// - formatDyHelpReplyInsert appends canonical public Help Center URLs only when portal is enabled
// - DyTriageBadge renders intent + lead fit score badge & respects paused / crm module guard
// - DyHelpReplyCard renders grounded AI cited reply draft with 1-tap insert (human still clicks Send)
//   and deterministic AI-off quick-insert links with ZERO "Hỏi Dy" / "Ask Dy" chatbot buttons (DESIGN.md 1.1)
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ConversationDetail,
  ConversationSummary,
  DyConversationTriage,
  DyHelpReplyDraftResult,
  DyHotLead,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  modules: ['kernel', 'social', 'crm'] as string[],
  org: 'ludy-shop' as string | null,
  orgEpoch: 1,
  triageData: null as DyConversationTriage | null,
  helpDraftData: null as DyHelpReplyDraftResult | null,
  queries: [] as Array<{ queryKey?: unknown; enabled?: unknown; queryFn?: unknown; staleTime?: unknown }>,
  mutations: [] as Array<{ onMutate?: () => unknown; onSuccess?: (res: unknown, vars: unknown, ctx: unknown) => void }>,
  hotLeads: undefined as DyHotLead[] | undefined,
  hotLeadCalls: [] as string[][],
  setQueriesDataCalls: [] as Array<{ filters: unknown }>,
  setQueryDataCalls: [] as Array<{ queryKey: unknown; data: unknown }>,
  invalidateQueriesCalls: [] as Array<{ queryKey?: unknown }>,
  toasts: [] as Array<[string, string | undefined]>,
  triageConversation: vi.fn(),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => state.toasts.push([message, tone]),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
}));

vi.mock('../src/components/conversation-drafts.tsx', () => ({
  activeOrg: () => state.org,
  activeOrgEpoch: () => state.orgEpoch,
  isSameOrgEpoch: (expectedOrg: string | null | undefined, expectedEpoch: number | undefined) =>
    expectedOrg === state.org && (expectedEpoch === undefined || expectedEpoch === state.orgEpoch),
}));

vi.mock('../src/lib/api.ts', () => ({
  client: {
    crm: {
      dyCskh: {
        triageConversation: (...args: unknown[]) => state.triageConversation(...args),
        triageGet: vi.fn(),
        hotLeads: async (input: { conversationIds: string[] }) => {
          state.hotLeadCalls.push(input.conversationIds);
          return { leads: input.conversationIds.slice(0, 1).map((conversationId) => ({ conversationId, intent: 'sales_lead', score: 80 })) };
        },
      },
    },
  },
  orpc: {
    chart: {
      get: { queryOptions: () => ({ queryKey: ['chart', 'get'], queryFn: async () => null }) },
      templates: { queryOptions: () => ({ queryKey: ['chart', 'templates'], queryFn: async () => [] }) },
    },
    crm: {
      dyCskh: {
        helpReplyDraft: {
          queryOptions: (opts: { input: unknown }) => ({
            queryKey: ['crm', 'dyCskh', 'helpReplyDraft', opts.input],
            queryFn: async () => state.helpDraftData,
          }),
        },
      },
    },
  },
  queryClient: {
    setQueryData: (queryKey: unknown, data: unknown) => {
      state.setQueryDataCalls.push({ queryKey, data });
    },
    invalidateQueries: (filters: { queryKey?: unknown }) => {
      state.invalidateQueriesCalls.push(filters);
    },
    setQueriesData: (filters: unknown, updater: (prev: DyHotLead[] | undefined) => DyHotLead[] | undefined) => {
      state.setQueriesDataCalls.push({ filters });
      return updater(state.hotLeads);
    },
  },
  errorMessage: (e: unknown) => String(e),
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: (opts: { queryKey?: unknown; enabled?: unknown; queryFn?: unknown; staleTime?: unknown }) => {
    state.queries.push({ queryKey: opts.queryKey, enabled: opts.enabled, queryFn: opts.queryFn, staleTime: opts.staleTime });
    const key = Array.isArray(opts.queryKey) ? opts.queryKey : [];
    if (Array.isArray(key[0]) && key[0].join('.') === 'crm.dyCskh.hotLeads') {
      return { data: state.hotLeads, isPending: false, isError: false };
    }
    if (key.includes('triage')) {
      return { data: state.triageData, isPending: false, isError: false };
    }
    if (key.includes('helpReplyDraft')) {
      return { data: state.helpDraftData, isPending: false, isError: false };
    }
    return { data: undefined, isPending: false, isError: false };
  },
  useMutation: (opts: { onMutate?: () => unknown; onSuccess?: (res: unknown, vars: unknown, ctx: unknown) => void }) => {
    state.mutations.push(opts);
    return { mutate: vi.fn(), isPending: false, error: null };
  },
}));

const { DyHelpReplyCard, DyTriageBadge, HOT_LEADS_KEY, HOT_LEAD_ROWS_MAX, HotLeadBadge, formatDyHelpReplyInsert, hotLeadCandidates, hotLeadFits, useHotLeads, withTriagedLead } = await import(
  '../src/components/conversation-dy-cskh.tsx'
);

const wrap = (node: React.ReactNode, locale: 'vi' | 'en' = 'vi') =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );

const sampleSummary = (): ConversationSummary =>
  ({
    id: 'conv-1',
    lastSeq: 2,
    status: 'new',
    kind: 'direct',
  }) as unknown as ConversationSummary;

const sampleDetail = (): ConversationDetail =>
  ({
    conversation: sampleSummary(),
    reply: { allowed: true, reason: null },
    messages: [
      {
        id: 'm1',
        seq: 1,
        direction: 'in',
        body: 'Shop ơi đổi trả mấy ngày ạ?',
        removed: false,
      },
    ],
    notes: [],
    draft: null,
    suggestions: [],
  }) as unknown as ConversationDetail;

describe('Dy CSKH & Sales Slice 1 Inbox UI (#13371)', () => {
  beforeEach(() => {
    state.modules = ['kernel', 'social', 'crm'];
    state.triageData = null;
    state.helpDraftData = null;
    state.queries = [];
    state.hotLeads = undefined;
    state.hotLeadCalls = [];
  });

  it('formats Help Center reply insert with canonical public links only when portal is enabled', () => {
    const citations = [
      {
        articleId: '11111111-1111-4111-8111-111111111111',
        slug: 'chinh-sach-doi-tra',
        title: 'Chính sách đổi trả',
        summary: 'Đổi trả trong 7 ngày',
        publicPath: '/-/help/ludy-shop/chinh-sach-doi-tra',
      },
    ];

    const withPortalVi = formatDyHelpReplyInsert({
      draft: 'Dạ shop đổi trả miễn phí trong 7 ngày ạ.',
      citations,
      portalEnabled: true,
      orgSlug: 'ludy-shop',
      origin: 'https://app.ludy.vn',
      locale: 'vi',
    });
    expect(withPortalVi).toContain('Tham khảo thêm:');
    expect(withPortalVi).toContain('https://app.ludy.vn/-/help/ludy-shop/chinh-sach-doi-tra');

    const withPortalEn = formatDyHelpReplyInsert({
      draft: 'Free returns within 7 days.',
      citations,
      portalEnabled: true,
      orgSlug: 'ludy-shop',
      origin: 'https://app.ludy.vn',
      locale: 'en',
    });
    expect(withPortalEn).toContain('Reference:');

    const withoutPortal = formatDyHelpReplyInsert({
      draft: 'Dạ shop đổi trả miễn phí trong 7 ngày ạ.',
      citations,
      portalEnabled: false,
      orgSlug: 'ludy-shop',
      origin: 'https://app.ludy.vn',
      locale: 'vi',
    });
    expect(withoutPortal).toBe('Dạ shop đổi trả miễn phí trong 7 ngày ạ.');
    expect(withoutPortal).not.toContain('https://');
  });

  it('renders DyTriageBadge with Vietnamese/English intent + lead score chip and pauses queries when paused', () => {
    state.triageData = {
      intent: 'pricing_quote',
      score: 88,
      tier: 'hot',
      rationale: 'Khách hỏi báo giá số lượng lớn.',
      tags: ['pricing-quote', 'high-intent'],
      source: 'ai',
      lastSeq: 2,
      triagedAt: '2026-12-28T00:00:00.000Z',
    };

    const htmlVi = wrap(<DyTriageBadge conversation={sampleSummary()} canWrite />);
    expect(htmlVi).toContain('data-testid="conversation-dy-triage-badge"');
    expect(htmlVi).toContain('Hỏi báo giá');
    expect(htmlVi).toContain('88/100');
    expect(htmlVi).not.toContain('Hỏi Dy');

    const htmlEn = wrap(<DyTriageBadge conversation={sampleSummary()} canWrite />, 'en');
    expect(htmlEn).toContain('Pricing quote');
    expect(htmlEn).toContain('88/100 · Hot');
    expect(htmlEn).not.toContain('Ask Dy');

    state.queries = [];
    wrap(<DyTriageBadge conversation={sampleSummary()} canWrite paused />);
    expect(state.queries[0]?.enabled).toBe(false);

    state.modules = ['kernel', 'social'];
    expect(wrap(<DyTriageBadge conversation={sampleSummary()} canWrite />)).toBe('');
  });

  it('renders DyHelpReplyCard for both cited AI reply draft and AI-off quick-insert fallback with zero coworker chat buttons', () => {
    const article = {
      articleId: '11111111-1111-4111-8111-111111111111',
      slug: 'chinh-sach-doi-tra',
      title: 'Chính sách đổi trả 7 ngày',
      summary: 'Đổi trả miễn phí trong 7 ngày.',
      publicPath: '/-/help/ludy-shop/chinh-sach-doi-tra',
    };

    // 1. Grounded AI cited reply draft mode
    state.helpDraftData = {
      ai: 'used',
      tainted: true,
      portalEnabled: true,
      orgSlug: 'ludy-shop',
      draft: 'Dạ shop hỗ trợ đổi trả miễn phí trong 7 ngày nếu còn nguyên tem nhãn ạ.',
      citations: [article],
      matchedArticles: [article],
    };
    const aiHtmlVi = wrap(<DyHelpReplyCard detail={sampleDetail()} onInsert={() => true} />, 'vi');
    expect(aiHtmlVi).toContain('data-testid="conversation-dy-help-reply-card"');
    expect(aiHtmlVi).toContain('data-testid="conversation-dy-help-draft-text"');
    expect(aiHtmlVi).toContain('data-testid="conversation-dy-help-citation-chinh-sach-doi-tra"');
    expect(aiHtmlVi).toContain('Chèn vào ô trả lời');
    expect(aiHtmlVi).toContain('AI đề xuất');
    expect(aiHtmlVi).not.toContain('Hỏi Dy');

    // Keeps card visible when the only outbound reply failed to send (customer still unanswered)
    const failedOutboundDetail = {
      ...sampleDetail(),
      messages: [
        ...sampleDetail().messages,
        {
          id: 'm2-failed',
          seq: 2,
          direction: 'out',
          body: 'Dạ shop đã hỗ trợ ạ.',
          removed: false,
          isAutoReply: false,
          sendState: 'failed',
        },
      ],
    } as unknown as ConversationDetail;
    expect(wrap(<DyHelpReplyCard detail={failedOutboundDetail} onInsert={() => true} />, 'vi')).toContain(
      'data-testid="conversation-dy-help-reply-card"',
    );

    // Hides card when staff has successfully replied to the customer's latest message
    const answeredDetail = {
      ...sampleDetail(),
      messages: [
        ...sampleDetail().messages,
        {
          id: 'm2',
          seq: 2,
          direction: 'out',
          body: 'Dạ shop đã hỗ trợ ạ.',
          removed: false,
          isAutoReply: false,
          sendState: 'sent',
        },
      ],
    } as unknown as ConversationDetail;
    expect(wrap(<DyHelpReplyCard detail={answeredDetail} onInsert={() => true} />, 'vi')).toBe('');

    // 2. AI-off deterministic fallback mode -> 1-click matched Help Center quick-insert links
    state.helpDraftData = {
      ai: 'off',
      tainted: false,
      portalEnabled: true,
      orgSlug: 'ludy-shop',
      draft: null,
      citations: [],
      matchedArticles: [article],
    };
    const fallbackHtmlVi = wrap(<DyHelpReplyCard detail={sampleDetail()} onInsert={() => true} />, 'vi');
    expect(fallbackHtmlVi).toContain('data-testid="conversation-dy-help-fallback-links"');
    expect(fallbackHtmlVi).toContain('data-testid="conversation-dy-help-quick-insert-chinh-sach-doi-tra"');
    expect(fallbackHtmlVi).toContain('Chính sách đổi trả 7 ngày');
    expect(fallbackHtmlVi).not.toContain('data-testid="conversation-dy-help-insert-draft"');
    expect(fallbackHtmlVi).not.toContain('Hỏi Dy');

    const fallbackHtmlEn = wrap(<DyHelpReplyCard detail={sampleDetail()} onInsert={() => true} />, 'en');
    expect(fallbackHtmlEn).toContain('Help Center');
    expect(fallbackHtmlEn).not.toContain('Ask Dy');

    // 3. Pauses query when Inbox settings drawer is open
    state.queries = [];
    wrap(<DyHelpReplyCard detail={sampleDetail()} paused onInsert={() => true} />);
    expect(state.queries[0]?.enabled).toBe(false);
  });
});

describe('hot leads in the conversation list (#13721)', () => {
  const row = (id: string, over: Partial<ConversationSummary> = {}): ConversationSummary =>
    ({ id, lastSeq: 1, status: 'new', kind: 'direct', intent: null, ...over }) as unknown as ConversationSummary;

  function Probe({ items, enabled = true }: { items: ConversationSummary[]; enabled?: boolean }) {
    const leads = useHotLeads(items, enabled);
    return (
      <>
        {items.map((c) => {
          const lead = leads.get(c.id);
          return lead ? <HotLeadBadge key={c.id} lead={lead} /> : null;
        })}
      </>
    );
  }

  beforeEach(() => {
    state.modules = ['kernel', 'social', 'crm'];
    state.org = 'ludy-shop';
    state.orgEpoch = 1;
    state.queries = [];
    state.mutations = [];
    state.hotLeads = undefined;
    state.hotLeadCalls = [];
    state.setQueriesDataCalls = [];
    state.setQueryDataCalls = [];
    state.invalidateQueriesCalls = [];
    state.toasts = [];
    state.triageConversation.mockReset();
  });

  it('asks only about rows that can be a lead to chase', () => {
    const items = [
      row('new'),
      row('priced', { intent: 'order_or_price' }),
      row('empty', { lastSeq: 0 }),
      row('resolved', { status: 'resolved' }),
      row('complaint', { intent: 'complaint' }),
      row('spam', { intent: 'spam' }),
    ];
    expect(hotLeadCandidates(items).map((c) => c.id)).toEqual(['new', 'priced']);
    expect(hotLeadCandidates(Array.from({ length: HOT_LEAD_ROWS_MAX + 5 }, (_, i) => row(`c${i}`)))).toHaveLength(HOT_LEAD_ROWS_MAX);
  });

  it('marks the hot row in both languages, with the intent and score for a screen reader', () => {
    state.hotLeads = [{ conversationId: 'a', intent: 'pricing_quote', score: 88 }];
    const html = wrap(<Probe items={[row('a'), row('b')]} />);
    expect(html.match(/data-testid="conversation-hot-lead"/g)).toHaveLength(1);
    expect(html).toContain('Khách nóng');
    expect(html).toContain('Hỏi báo giá');
    expect(html).toContain('88/100');
    expect(wrap(<Probe items={[row('a')]} />, 'en')).toContain('Hot lead');
  });

  it('drops the mark once the row is resolved or labelled as something else or CRM is off, and keeps it while the list is paused', () => {
    state.hotLeads = [{ conversationId: 'a', intent: 'sales_lead', score: 80 }];
    expect(wrap(<Probe items={[row('a', { status: 'resolved' }), row('b')]} />)).not.toContain('conversation-hot-lead');
    expect(wrap(<Probe items={[row('a', { intent: 'spam' }), row('b')]} />)).not.toContain('conversation-hot-lead');
    expect(wrap(<Probe items={[row('a')]} enabled={false} />)).toContain('conversation-hot-lead');
    state.modules = ['kernel', 'social'];
    expect(wrap(<Probe items={[row('a')]} />)).not.toContain('conversation-hot-lead');
  });

  it('follows the score saved from an open thread, and gives way to a suggestion that says otherwise', () => {
    const triage: DyConversationTriage = {
      intent: 'pricing_quote', score: 90, tier: 'hot', rationale: '', tags: [], source: 'ai', lastSeq: 1, triagedAt: '2026-12-28T00:00:00.000Z',
    };
    const other: DyHotLead = { conversationId: 'b', intent: 'sales_lead', score: 75 };
    expect(withTriagedLead([other], 'a', triage)).toEqual([other, { conversationId: 'a', intent: 'pricing_quote', score: 90 }]);
    expect(withTriagedLead([other], 'b', { ...triage, intent: 'support', score: 30, tier: 'cold' })).toEqual([]);
    expect(withTriagedLead(undefined, 'a', triage)).toBeUndefined();
    expect([null, 'order_or_price', 'question', 'complaint', 'invoice_request', 'spam'].filter((s) => hotLeadFits(s as Parameters<typeof hotLeadFits>[0]))).toEqual([null, 'order_or_price', 'question']);
  });

  it('reads nothing without the CRM app or without rows, and reads many rows in bounded calls', async () => {
    wrap(<Probe items={[]} />);
    state.modules = ['kernel', 'social'];
    wrap(<Probe items={[row('a')]} />);
    expect(state.queries.map((q) => q.enabled)).toEqual([false, false]);

    state.modules = ['kernel', 'social', 'crm'];
    state.queries = [];
    wrap(<Probe items={Array.from({ length: 120 }, (_, i) => row(`c${i}`))} />);
    expect(state.queries[0]?.enabled).toBe(true);
    const leads = await (state.queries[0] as { queryFn: () => Promise<DyHotLead[]> }).queryFn();
    expect(state.hotLeadCalls.map((ids) => ids.length)).toEqual([50, 50, 20]);
    expect(leads.map((l) => l.conversationId)).toEqual(['c0', 'c50', 'c100']);
  });

  it('scopes list triage cache updates to the active org and matching lastSeq, and ignores stale org epochs', async () => {
    const triage: DyConversationTriage = {
      intent: 'pricing_quote',
      score: 90,
      tier: 'hot',
      rationale: '',
      tags: [],
      source: 'ai',
      lastSeq: 1,
      triagedAt: '2026-12-28T00:00:00.000Z',
    };
    state.triageConversation.mockImplementationOnce(async () => ({ ai: 'used', persisted: true, triage }));
    wrap(<DyTriageBadge conversation={row('a')} canWrite />);
    await (state.queries[0] as { queryFn: () => Promise<unknown> }).queryFn();
    expect(state.setQueriesDataCalls).toHaveLength(1);
    const filters = state.setQueriesDataCalls[0]?.filters as {
      queryKey: unknown;
      predicate: (query: { queryKey: readonly unknown[] }) => boolean;
    };
    expect(filters.queryKey).toEqual([...HOT_LEADS_KEY, 'ludy-shop']);
    expect(filters.predicate({ queryKey: [...HOT_LEADS_KEY, 'ludy-shop', 'a:1,b:2'] })).toBe(true);
    expect(filters.predicate({ queryKey: [...HOT_LEADS_KEY, 'ludy-shop', 'a:2,b:2'] })).toBe(false);
    expect(filters.predicate({ queryKey: [...HOT_LEADS_KEY, 'ludy-shop', 'b:1'] })).toBe(false);

    state.setQueriesDataCalls = [];
    state.triageConversation.mockImplementationOnce(async () => {
      state.org = 'other-org';
      state.orgEpoch = 2;
      return { ai: 'used', persisted: true, triage };
    });
    state.org = 'ludy-shop';
    state.orgEpoch = 1;
    state.queries = [];
    wrap(<DyTriageBadge conversation={row('a')} canWrite />);
    await (state.queries[0] as { queryFn: () => Promise<unknown> }).queryFn();
    expect(state.setQueriesDataCalls).toEqual([]);
  });

  it('does not cache or show stale triage on persisted=false (unless ai=cached), and invalidates + warns on refresh (#13746)', async () => {
    const staleTriage: DyConversationTriage = {
      intent: 'pricing_quote',
      score: 88,
      tier: 'hot',
      rationale: '',
      tags: [],
      source: 'ai',
      lastSeq: 1,
      triagedAt: '2026-12-28T00:00:00.000Z',
    };
    state.triageConversation.mockImplementationOnce(async () => ({ ai: 'used', persisted: false, triage: staleTriage }));
    wrap(<DyTriageBadge conversation={row('a')} canWrite />);
    const q = state.queries[0] as {
      queryFn: () => Promise<unknown>;
      staleTime: (query: { state: { data: unknown } }) => number;
    };
    expect(await q.queryFn()).toBeNull();
    expect(state.setQueriesDataCalls).toEqual([]);
    expect(state.invalidateQueriesCalls).toEqual([{ queryKey: [...HOT_LEADS_KEY, 'ludy-shop'] }]);
    expect(q.staleTime({ state: { data: null } })).toBe(0);
    expect(q.staleTime({ state: { data: staleTriage } })).toBe(10 * 60_000);

    // Refresh mutation started at seq 1 and completing after re-render at seq 2 must write only to the captured seq 1 key (never clobber seq 2).
    const refreshOpts = state.mutations[0]!;
    const ctx = refreshOpts.onMutate?.();
    state.mutations = [];
    wrap(<DyTriageBadge conversation={row('a', { lastSeq: 2 })} canWrite />);
    const rerenderedRefreshOpts = state.mutations[0]!;
    state.invalidateQueriesCalls = [];
    state.setQueryDataCalls = [];
    rerenderedRefreshOpts.onSuccess?.({ ai: 'used', persisted: false, triage: staleTriage }, undefined, ctx);
    expect(state.setQueryDataCalls).toEqual([
      { queryKey: ['crm', 'dyCskh', 'triage', 'ludy-shop', 'a', 1, 'vi'], data: null },
    ]);
    expect(state.invalidateQueriesCalls).toEqual([{ queryKey: [...HOT_LEADS_KEY, 'ludy-shop'] }]);
    expect(state.toasts).toHaveLength(1);
    expect(state.toasts[0]?.[1]).toBe('error');

    // Same captured key invariant on persisted=true after seq advances from 1 to 2.
    state.setQueryDataCalls = [];
    rerenderedRefreshOpts.onSuccess?.({ ai: 'used', persisted: true, triage: staleTriage }, undefined, ctx);
    expect(state.setQueryDataCalls).toEqual([
      { queryKey: ['crm', 'dyCskh', 'triage', 'ludy-shop', 'a', 1, 'vi'], data: staleTriage },
    ]);

    // Read-only viewer keeps 10-minute staleTime even when triageGet returns null.
    state.queries = [];
    wrap(<DyTriageBadge conversation={row('a')} canWrite={false} />);
    const readQ = state.queries[0] as { staleTime: (query: { state: { data: unknown } }) => number };
    expect(readQ.staleTime({ state: { data: null } })).toBe(10 * 60_000);

    // Cached server result (ai: 'cached', persisted: false) is still returned and synced to the list.
    state.queries = [];
    state.setQueriesDataCalls = [];
    state.invalidateQueriesCalls = [];
    state.triageConversation.mockImplementationOnce(async () => ({ ai: 'cached', persisted: false, triage: staleTriage }));
    wrap(<DyTriageBadge conversation={row('a')} canWrite />);
    expect(await (state.queries[0] as { queryFn: () => Promise<unknown> }).queryFn()).toEqual(staleTriage);
    expect(state.setQueriesDataCalls).toHaveLength(1);
    expect(state.invalidateQueriesCalls).toEqual([]);
  });
});
