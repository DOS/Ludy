// SPDX-License-Identifier: AGPL-3.0-only
// The card on a published post (W3, #3834), rendered on the server with the API's answers seeded in the cache: the action that boosts a post, where each state of
// its boost stands, what each role is offered, and that with running ads off, a post that cannot be boosted, or ads not installed there is nothing at all (no button).
// The panel itself opens in a portal and is covered end to end (e2e/tests/ads-boost.spec.ts).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ADS_BOOST_STATES, type AdsBoostOptions, type AdsBoostState, type AdsBoostStateView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const modules = vi.hoisted(() => ({ installed: ['ads', 'social'] as string[] }));
const config = vi.hoisted(() => ({ aiEnabled: true }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, search }: { children?: ReactNode; to: string; params?: Record<string, string>; search?: Record<string, string> }) =>
      createElement('a', { href: to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '') + (search ? `?draft=${search.draft}` : '') }, children),
  };
});
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => config }));
vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), installedModules: () => modules.installed }));
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({ queryKey: options?.input === undefined ? path : [...path, options.input], queryFn: () => Promise.reject(new Error('not fetched')) });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e), isStepUpRequired: () => false, client: {} };
});

vi.mock('../src/components/form-panel.tsx', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    FormPanel: (p: { title: string; footer: ReactNode | ((close: () => void) => ReactNode); children: ReactNode }) =>
      createElement('section', { 'aria-label': p.title }, p.children, typeof p.footer === 'function' ? p.footer(() => undefined) : p.footer),
  };
});
vi.mock('../src/components/two-factor.tsx', () => ({
  StepUpDialog: () => null,
}));

const { BoostCard, BoostSuggestions } = await import('../src/components/ads-boost.tsx');
const { BoostPanel } = await import('../src/components/ads-boost-panel.tsx');

function render(node: ReactNode, locale: 'en' | 'vi' = 'en'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const POST_ID = '3f2b8c1e-4d5a-4e6f-8a9b-0c1d2e3f4a5b';
const post = (over: Record<string, unknown> = {}) => ({
  id: POST_ID,
  title: null,
  body: 'Khai trương chi nhánh mới vào thứ Bảy này.',
  linkUrl: null,
  archivedAt: null,
  variants: [{ provider: 'facebook_page', connectionId: 'page-1', status: 'published', externalUrl: 'https://www.facebook.com/page/posts/1', removedAt: null, publishedAt: '2026-11-17T00:00:00.000Z' }],
  ...over,
});
const options = (over: Partial<AdsBoostOptions> = {}): AdsBoostOptions => ({ enabled: true, reason: null, accounts: [{ id: 'a1', name: 'Quảng cáo cửa hàng', currency: 'VND', provider: 'sandbox_ads' }], pages: [{ id: 'page-1', name: 'Trang cửa hàng' }], ...over });
const boost = (state: AdsBoostState, over: Partial<AdsBoostStateView> = {}): AdsBoostStateView => ({
  postId: POST_ID,
  draftId: '11111111-1111-4111-8111-111111111111',
  adAccountId: 'a1',
  adAccountName: 'Quảng cáo cửa hàng',
  currency: 'VND',
  state,
  objective: 'messenger',
  proposalId: state === 'waiting_approval' ? '22222222-2222-4222-8222-222222222222' : null,
  launchId: null,
  step: null,
  stopReason: null,
  maxSpend: '300000',
  days: 3,
  startOn: '2026-11-20',
  endOn: '2026-11-22',
  updatedAt: '2026-11-19T00:00:00.000Z',
  ...over,
});

function seed(role: string | null, opts: AdsBoostOptions | null, states: AdsBoostStateView[]) {
  client.current.clear();
  client.current.setQueryData(['me', 'get'], { orgs: role === null ? [] : [{ slug: 'acme', role }] });
  if (opts) client.current.setQueryData(['ads', 'boostOptions'], opts);
  client.current.setQueryData(['ads', 'boostStates', { postIds: [POST_ID] }], states);
}

const card = (over: Record<string, unknown> = {}, locale: 'en' | 'vi' = 'en') => render(<BoostCard slug="acme" post={post(over) as never} />, locale);

describe('the boost card on a published post', () => {
  beforeEach(() => {
    modules.installed = ['ads', 'social'];
  });

  it('offers the action on a published post when running ads is on, to an owner, an admin and a member', () => {
    for (const role of ['owner', 'admin', 'member']) {
      seed(role, options(), []);
      const html = card();
      expect(html, role).toContain('data-testid="boost-card"');
      expect(html, role).toContain('data-testid="boost-open"');
      expect(html, role).toContain('Boost post');
    }
    seed('owner', options(), []);
    expect(card({}, 'vi')).toContain('Đẩy bài');
  });

  it('has no button, no card and no words when running ads is off, launches are blocked or no account can run ads', () => {
    for (const reason of ['writing_off', 'launches_blocked', 'no_account'] as const) {
      seed('owner', options({ enabled: false, reason, accounts: [], pages: [] }), []);
      expect(card(), reason).toBe('');
    }
  });

  it('has nothing for a viewer, for a post that cannot be boosted, or when ads is not installed', () => {
    seed('viewer', options(), []);
    expect(card()).toBe('');
    seed('owner', options(), []);
    expect(card({ archivedAt: '2026-11-18T00:00:00.000Z' })).toBe('');
    expect(card({ variants: [{ provider: 'linkedin', connectionId: 'l1', status: 'published', externalUrl: null, removedAt: null, publishedAt: null }] })).toBe('');
    expect(card({ variants: [{ provider: 'facebook_page', connectionId: 'page-1', status: 'draft', externalUrl: null, removedAt: null, publishedAt: null }] })).toBe('');
    modules.installed = ['social'];
    expect(card()).toBe('');
  });

  it('shows where each state of the boost stands, with the amount and the days, and the way to its request or its draft', () => {
    for (const state of ADS_BOOST_STATES) {
      seed('member', options(), [boost(state)]);
      const html = card();
      expect(html, state).toContain(`data-state="${state}"`);
      expect(html, state).toContain('The most it can spend is');
      expect(html, state).toContain('See it in Campaigns');
      // Only a boost that is waiting has a request in the Inbox.
      expect(html.includes('Open the request in the Inbox'), state).toBe(state === 'waiting_approval');
    }
    seed('owner', options(), [boost('waiting_approval')]);
    expect(card()).toContain('href="/o/acme/inbox/22222222-2222-4222-8222-222222222222"');
    expect(card()).toContain('Waiting for approval');
  });

  it('offers to continue a draft and to boost again once a boost is over, and nothing while one is waiting or running', () => {
    seed('owner', options(), [boost('draft')]);
    expect(card()).toContain('Continue the draft');
    for (const state of ['stopped', 'failed', 'cancelled', 'ended'] as const) {
      seed('owner', options(), [boost(state)]);
      expect(card(), state).toContain('Boost again');
    }
    for (const state of ['waiting_approval', 'queued', 'launching', 'live', 'needs_attention'] as const) {
      seed('owner', options(), [boost(state)]);
      expect(card(), state).not.toContain('data-testid="boost-open"');
    }
    // Owners and admins can open a waiting boost proposal directly onto the inline approval card (#8207), while members only see the waiting link.
    seed('owner', options(), [boost('waiting_approval')]);
    expect(card({}, 'vi')).toContain('data-testid="boost-review-open"');
    expect(card({}, 'vi')).toContain('Xem và duyệt');
    seed('member', options(), [boost('waiting_approval')]);
    expect(card({}, 'vi')).not.toContain('data-testid="boost-review-open"');
  });

  it('still shows the state of a boost while running ads is off (no button), so a person sees what is going on', () => {
    seed('owner', options({ enabled: false, reason: 'writing_off', accounts: [], pages: [] }), [boost('live')]);
    const html = card();
    expect(html).toContain('data-state="live"');
    expect(html).not.toContain('data-testid="boost-open"');
  });

  it('says a created boost starts on its first day', () => {
    seed('owner', options(), [boost('launching', { step: 'paused' })]);
    expect(card()).toContain('Created, starts on its first day');
    seed('owner', options(), [boost('launching', { step: 'ad_set' })]);
    expect(card()).toContain('Being created at the ad platform');
  });
});

// The posts the coworker suggests (DESIGN.md 5.6, #6747): the shared header names the marketing coworker with AI on, and with AI off the same list keeps a plain heading.
describe('the boost suggestions on the Campaigns screen', () => {
  const suggestions = (locale: 'en' | 'vi' = 'en') => {
    client.current.clear();
    client.current.setQueryData(['me', 'get'], { orgs: [{ slug: 'acme', role: 'owner' }] });
    client.current.setQueryData(['ads', 'boostOptions'], options());
    client.current.setQueryData(['social', 'posts', 'list', { stage: 'done', limit: 30 }], []);
    client.current.setQueryData(['social', 'metrics', 'summary', { days: 14 }], []);
    return render(<BoostSuggestions slug="acme" />, locale);
  };

  it('names the coworker through the shared attribution header, as a labelled region', () => {
    modules.installed = ['ads', 'social'];
    config.aiEnabled = true;
    const html = suggestions();
    expect(html).toContain('data-testid="boost-suggestions"');
    expect(html).toContain('data-testid="coworker-attribution"');
    expect(html).toMatch(/text-xs font-medium text-foreground[^>]*>Uy</);
    expect(html).toContain('<h2');
    expect(html).toContain('aria-label="Posts suggested for boosting"');
    expect(suggestions('vi')).toContain('Bài được gợi ý nên đẩy');
  });

  it('keeps the list with AI off, under a plain heading that names no coworker', () => {
    modules.installed = ['ads', 'social'];
    config.aiEnabled = false;
    const html = suggestions();
    config.aiEnabled = true;
    expect(html).toContain('data-testid="boost-suggestions"');
    expect(html).toContain('Posts worth boosting');
    expect(html).not.toContain('data-testid="coworker-attribution"');
  });
});

describe('inline boost approval inside BoostPanel (#8207)', () => {
  const PROPOSAL_ID = '22222222-2222-4222-8222-222222222222';
  const launchChange = {
    change: 'campaign_launch' as const,
    draftId: '11111111-1111-4111-8111-111111111111',
    adAccountId: 'a1',
    adAccountName: 'Quảng cáo cửa hàng',
    amount: '300000',
    currency: 'VND',
    days: 3,
    origin: 'ai' as const,
    aiFields: ['dailyBudget', 'targeting'],
    pageName: 'Trang cửa hàng',
    plan: {
      name: 'Đẩy bài khai trương',
      objective: 'messenger' as const,
      dailyBudget: '100000',
      startOn: '2026-11-20',
      endOn: '2026-11-22',
      linkUrl: null,
      pageConnectionId: 'page-1',
      targeting: {
        locations: [{ country: 'VN', region: 'TP.HCM' }],
        ageMin: 22,
        ageMax: 45,
        gender: 'all' as const,
        interests: [],
      },
      variants: [{ headline: 'Khai trương', primaryText: 'Giảm 20% cuối tuần này', callToAction: 'send_message' as const }],
    },
  };

  function seedApproval(opts: { canApprove: boolean; approveReason?: string | null; status?: string; canLaunch?: boolean; canManage?: boolean }) {
    client.current.clear();
    client.current.setQueryData(['inbox', 'get', { id: PROPOSAL_ID }], {
      id: PROPOSAL_ID,
      kind: 'ads.campaign_launch',
      title: 'Duyệt chiến dịch Đẩy bài khai trương',
      status: opts.status ?? 'pending',
      revision: 1,
      canApprove: opts.canApprove,
      approveReason: opts.approveReason ?? null,
    });
    client.current.setQueryData(['ads', 'proposal', { id: PROPOSAL_ID }], {
      change: launchChange,
      canLaunch: opts.canLaunch ?? true,
    });
    client.current.setQueryData(['ads', 'writeState'], {
      writeEnabled: true,
      launchesBlocked: false,
      updatedAt: null,
      caps: [{ scope: 'org', adAccountId: null, period: 'monthly', amount: '5000000', currency: 'VND', setBy: 'u1', setAt: '2026-11-01T00:00:00.000Z' }],
      waiting: [],
    });
  }

  it('renders the shared AdsProposalCard inline with formatted amount, period, spend cap, focusable region, and 44px Cho phép chi button for an eligible approver', () => {
    seedApproval({ canApprove: true });
    const html = render(
      <BoostPanel slug="acme" post={post() as never} options={options()} canManage initialProposalId={PROPOSAL_ID} onClose={() => undefined} />,
      'vi',
    );
    expect(html).toContain('data-testid="boost-inline-approval"');
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain('data-testid="ads-change"');
    expect(html).toContain('data-testid="ads-plan-amount"');
    expect(html).toContain('data-testid="boost-spend-caps"');
    expect(html).toContain('data-testid="boost-inline-approve"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('Cho phép chi');
    expect(html).not.toContain('data-testid="boost-waiting"');
  });

  it('uses the held-only approval label when the deployment has no launch writer', () => {
    seedApproval({ canApprove: true, canLaunch: false });
    const html = render(
      <BoostPanel slug="acme" post={post() as never} options={options()} canManage initialProposalId={PROPOSAL_ID} onClose={() => undefined} />,
      'vi',
    );
    expect(html).toContain('data-testid="ads-no-launcher"');
    expect(html).toContain('Cho phép giữ chỗ');
  });

  it('shows four-eyes waiting state with no approve button when another owner/admin must approve', () => {
    seedApproval({ canApprove: false, approveReason: 'four_eyes' });
    const html = render(
      <BoostPanel slug="acme" post={post() as never} options={options()} canManage initialProposalId={PROPOSAL_ID} onClose={() => undefined} />,
      'vi',
    );
    expect(html).toContain('data-testid="ads-change"');
    expect(html).toContain('data-testid="boost-waiting"');
    expect(html).toContain('Cần một người khác duyệt');
    expect(html).not.toContain('data-testid="boost-inline-approve"');
  });

  it('shows only waiting for approval and no approve button for a member who cannot approve', () => {
    seedApproval({ canApprove: false, approveReason: 'not_eligible', canManage: false });
    const html = render(
      <BoostPanel slug="acme" post={post() as never} options={options()} canManage={false} initialProposalId={PROPOSAL_ID} onClose={() => undefined} />,
      'vi',
    );
    expect(html).toContain('data-testid="boost-waiting"');
    expect(html).toContain('Đang chờ duyệt trong Hộp thư');
    expect(html).not.toContain('data-testid="boost-inline-approve"');
    expect(html).not.toContain('data-testid="ads-change"');
  });
});
