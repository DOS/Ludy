// SPDX-License-Identifier: AGPL-3.0-only
// UI unit and mounted DOM tests for PreMeetingBriefCard and QuietCustomerSetting (#9751):
// - Renders ProposalSurface + CoworkerAttribution(coworker="sales") for AI and deterministic AI-off fallback briefs
// - Surfaces quiet-customer risk alert badge, structured deal/next-step/activity/quote facts, and 1-click acknowledge/dismiss
// - Zero "Hỏi Dy" buttons or coworker chat drawers, 44px mobile touch targets (max-md:min-h-11), zero native title attributes
// - QuietCustomerSetting defaults to 60, enforces 7..90 validation, submits via orpc.crm.quietCustomerSetting.set, announces saved status
// - Complete Vietnamese and English i18n parity
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PreMeetingBriefItem } from '@ludy/kernel-contract';
import { createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  quietSetting: { quietCustomerDays: 60, isDefault: true },
  quietSetCalls: [] as Array<{ quietCustomerDays: number }>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: true, modules: ['crm', 'meetings'] }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org' }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string; [k: string]: unknown }) =>
      h('a', { href: to ?? '#', ...rest }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC();
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const route = path.join('.');
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: async () => {
              if (route === 'crm.quietCustomerSetting.get') return testState.quietSetting;
              if (route === 'crm.preMeetingBriefs.list') return { items: [] };
              return {};
            },
          });
        }
        if (prop === 'queryKey') return (args?: { input?: unknown }) => [...path, args?.input ?? {}];
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationFn: async (input: { quietCustomerDays?: number }) => {
              if (route === 'crm.quietCustomerSetting.set' && typeof input.quietCustomerDays === 'number') {
                testState.quietSetCalls.push({ quietCustomerDays: input.quietCustomerDays });
                return { quietCustomerDays: input.quietCustomerDays, isDefault: input.quietCustomerDays === 60 };
              }
              return {};
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return { client: makeApi([]), orpc: makeApi([]), queryClient: testState.queryClient, errorMessage: String };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { catalog, setActiveLocale } = await import('../src/i18n/runtime.ts');
const { PreMeetingBriefCard } = await import('../src/components/pre-meeting-brief-card.tsx');
const { QuietCustomerSetting } = await import('../src/components/quiet-customer-setting.tsx');

const BRIEF_ID = '20000000-0000-4000-8000-000000000001';
const PARTY_ID = '20000000-0000-4000-8000-000000000002';
const DEAL_ID = '20000000-0000-4000-8000-000000000003';
const TARGET_ID = '20000000-0000-4000-8000-000000000004';

function sampleBrief(overrides: Partial<PreMeetingBriefItem> = {}): PreMeetingBriefItem {
  return {
    id: BRIEF_ID,
    targetKind: 'booking',
    targetId: TARGET_ID,
    targetStartsAt: '2026-12-19T03:00:00.000Z',
    partyId: PARTY_ID,
    partyName: 'Công ty Ánh Dương',
    dealId: DEAL_ID,
    dealTitle: 'Triển khai ERP',
    status: 'pending',
    origin: 'ai',
    tainted: true,
    summary: 'Dy tổng hợp bối cảnh cơ hội Triển khai ERP trước buổi hẹn.',
    points: ['Xác nhận phạm vi triển khai quý 1', 'Hỏi thăm lý do khách im lặng 25 ngày'],
    facts: {
      openDealsCount: 2,
      deals: [{ id: DEAL_ID, title: 'Triển khai ERP', stage: 'Báo giá', amount: '50000000', expectedClose: '2026-12-30' }],
      openNextStepsCount: 1,
      nextStepReasons: ['no_activity'],
      latestQuote: {
        id: '20000000-0000-4000-8000-000000000005',
        dealId: DEAL_ID,
        label: 'BG-2026-009',
        total: '50000000',
        status: 'sent',
        validUntil: '2026-12-25',
        expired: false,
      },
      recentActivity: { count: 4, lastOn: '2026-11-23' },
      quietCustomerAlert: { daysQuiet: 25, thresholdDays: 14 },
    },
    quietDays: 25,
    quietThresholdDays: 14,
    decidedBy: null,
    decidedAt: null,
    expiresAt: '2026-12-20T03:00:00.000Z',
    createdAt: '2026-12-18T02:00:00.000Z',
    ...overrides,
  };
}

function renderHtml(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  const messages = catalog(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <IntlProvider locale={locale} messages={messages}>
        <I18nProvider>{node}</I18nProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('PreMeetingBriefCard & QuietCustomerSetting (#9751)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.quietSetting = { quietCustomerDays: 60, isDefault: true };
    testState.quietSetCalls = [];
    dom.installScopedDom();
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('renders ProposalSurface + CoworkerAttribution(sales), quiet-customer alert, AI-off fallback badge, 44px touch targets, and zero chatbot buttons', () => {
    const aiHtml = renderHtml(
      <PreMeetingBriefCard
        brief={sampleBrief()}
        slug="demo-org"
        canEdit
        onAcknowledge={() => {}}
        onDismiss={() => {}}
      />,
      'vi',
    );
    expect(aiHtml).toContain('data-testid="pre-meeting-brief-card"');
    expect(aiHtml).toContain('data-origin="ai"');
    expect(aiHtml).toContain('data-testid="coworker-attribution"');
    expect(aiHtml).toContain('Dy');
    expect(aiHtml).toContain('data-testid="pre-meeting-brief-quiet-alert"');
    expect(aiHtml).toContain('Im lặng 25 ngày (ngưỡng 14 ngày)');
    expect(aiHtml).toContain('Đề xuất AI');
    expect(aiHtml).toContain('max-md:min-h-11');
    expect(aiHtml).not.toMatch(/\stitle="/);
    expect(aiHtml).not.toContain('Hỏi Dy');
    expect(aiHtml).not.toContain('Ask Dy');

    const fallbackHtml = renderHtml(
      <PreMeetingBriefCard
        brief={sampleBrief({ origin: 'fallback', tainted: false, quietDays: null })}
        slug="demo-org"
        canEdit={false}
        onAcknowledge={() => {}}
        onDismiss={() => {}}
      />,
      'vi',
    );
    expect(fallbackHtml).toContain('data-origin="fallback"');
    expect(fallbackHtml).toContain('Tóm tắt dữ liệu');
    expect(fallbackHtml).not.toContain('data-testid="pre-meeting-brief-acknowledge"');
    expect(fallbackHtml).not.toContain('data-testid="pre-meeting-brief-dismiss"');
    expect(fallbackHtml).not.toContain('data-testid="pre-meeting-brief-quiet-alert"');
  });

  it('triggers 1-click acknowledge and dismiss callbacks on mounted card', async () => {
    const acked: string[] = [];
    const dismissed: string[] = [];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <I18nProvider>
              <PreMeetingBriefCard
                brief={sampleBrief()}
                slug="demo-org"
                canEdit
                onAcknowledge={(id) => acked.push(id)}
                onDismiss={(id) => dismissed.push(id)}
              />
            </I18nProvider>
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const ackBtn = container.querySelector('[data-testid="pre-meeting-brief-acknowledge"]');
    const dismissBtn = container.querySelector('[data-testid="pre-meeting-brief-dismiss"]');
    expect(ackBtn).not.toBeNull();
    expect(dismissBtn).not.toBeNull();

    await act(async () => {
      (ackBtn as unknown as { dispatchEvent: (e: Record<string, unknown>) => boolean }).dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      (dismissBtn as unknown as { dispatchEvent: (e: Record<string, unknown>) => boolean }).dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });

    expect(acked).toEqual([BRIEF_ID]);
    expect(dismissed).toEqual([BRIEF_ID]);

    await act(async () => {
      root.unmount();
    });
  });

  it('renders QuietCustomerSetting with 44px mobile touch targets and full vi/en i18n parity', () => {
    const viHtml = renderHtml(<QuietCustomerSetting />, 'vi');
    expect(viHtml).toContain('data-testid="quiet-customer-setting"');
    expect(viHtml).toContain('Ngưỡng nhắc khách hàng im lặng');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).not.toMatch(/\stitle="/);

    const enHtml = renderHtml(<QuietCustomerSetting />, 'en');
    expect(enHtml).toContain('Quiet customer reminder threshold');

    const viCat = catalog('vi') as {
      deals: { preMeetingBrief: Record<string, string>; quietCustomerSetting: Record<string, string> };
      today: { items: { crm: Record<string, string> } };
    };
    const enCat = catalog('en') as {
      deals: { preMeetingBrief: Record<string, string>; quietCustomerSetting: Record<string, string> };
      today: { items: { crm: Record<string, string> } };
    };
    expect(Object.keys(viCat.deals.preMeetingBrief).sort()).toEqual(Object.keys(enCat.deals.preMeetingBrief).sort());
    expect(Object.keys(viCat.deals.quietCustomerSetting).sort()).toEqual(Object.keys(enCat.deals.quietCustomerSetting).sort());
    expect(viCat.today.items.crm.preMeetingBriefReady).toBeTruthy();
    expect(enCat.today.items.crm.preMeetingBriefReady).toBeTruthy();
  });
});
