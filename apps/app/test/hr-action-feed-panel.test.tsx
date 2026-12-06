// SPDX-License-Identifier: AGPL-3.0-only
// Stage 14A (S14-1, #6971): UI SSR, interactive DOM bucket-filtering, 1-click links,
// Vy 0 VND brief, 44 px tap targets, and vi/en i18n parity tests for HrActionFeedPanel.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_ACTION_FEED_BRIEF_KEYS,
  HR_ACTION_FEED_ITEM_IDS,
  type HrActionFeedResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const routerState = vi.hoisted(() => ({
  slug: 'acme-hr',
  pushed: [] as string[],
}));

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: routerState.slug }),
  useRouter: () => ({
    history: {
      push: (path: string) => {
        routerState.pushed.push(path);
      },
    },
  }),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: cache.current,
    getCurrentOrg: () => routerState.slug,
    errorMessage: (e: unknown) => String(e),
  };
});

// Install scoped DOM before importing react-dom/client so React 19 registers event listeners on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { HrActionFeedPanel } = await import('../src/components/hr-action-feed-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const SAMPLE_FEED: HrActionFeedResult = {
  todayVn: '2026-11-22',
  windowDays: 30,
  callerRole: 'owner',
  isL1Manager: false,
  llmCost: 0,
  items: [
    {
      id: 'contract-renewal-overdue',
      category: 'contract_renewal',
      bucket: 'overdue',
      count: 1,
      dueDate: '2026-11-10',
      daysRemaining: -12,
      href: '/hr/employees?focus=expiring',
      tabHint: 'contracts',
      severity: 'critical',
    },
    {
      id: 'probation-upcoming',
      category: 'probation',
      bucket: 'within_7d',
      count: 2,
      dueDate: '2026-11-26',
      daysRemaining: 4,
      href: '/hr/employees?focus=probation',
      tabHint: 'probation',
      severity: 'warn',
    },
    {
      id: 'pli-01-window',
      category: 'pli_01_window',
      bucket: 'days_8_15',
      count: 1,
      dueDate: '2026-12-05',
      daysRemaining: 13,
      href: '/hr/declarations',
      tabHint: '01_pli',
      severity: 'info',
    },
    {
      id: 'open-appraisal-cycles',
      category: 'open_appraisal_cycles',
      bucket: 'days_16_30',
      count: 1,
      dueDate: '2026-12-12',
      daysRemaining: 20,
      href: '/hr/employees',
      tabHint: 'appraisal',
      severity: 'info',
    },
    {
      id: 'draft-payroll-runs',
      category: 'draft_payroll_runs',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/payroll',
      tabHint: 'payroll_runs',
      severity: 'warn',
    },
    {
      id: 'pending-approvals',
      category: 'pending_approvals',
      bucket: 'attention',
      count: 3,
      dueDate: null,
      daysRemaining: null,
      href: '/hr/attendance',
      tabHint: 'approvals',
      severity: 'warn',
    },
  ],
  bucketCounts: {
    total: 9,
    overdue: 1,
    within_7d: 2,
    days_8_15: 1,
    days_16_30: 1,
    attention: 4,
  },
  weeklyBrief: [
    {
      key: 'contractRenewalOverdue',
      category: 'contract_renewal',
      bucket: 'overdue',
      params: { count: 1, date: '2026-11-10', days: 12 },
    },
    {
      key: 'probationUpcoming',
      category: 'probation',
      bucket: 'within_7d',
      params: { count: 2, date: '2026-11-26', days: 4 },
    },
    {
      key: 'pli01Window',
      category: 'pli_01_window',
      bucket: 'days_8_15',
      params: { count: 1, date: '2026-12-05', days: 13, period: '2026' },
    },
  ],
};

const EMPTY_FEED: HrActionFeedResult = {
  todayVn: '2026-11-22',
  windowDays: 30,
  callerRole: 'owner',
  isL1Manager: false,
  llmCost: 0,
  items: [],
  bucketCounts: {
    total: 0,
    overdue: 0,
    within_7d: 0,
    days_8_15: 0,
    days_16_30: 0,
    attention: 0,
  },
  weeklyBrief: [],
};

function renderSsr(ui: ReactNode, locale: 'vi' | 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true } as unknown as Event);
}

describe('HR Stage 14A Action Feed Panel UI (#6971)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    cache.current.clear();
    routerState.slug = 'acme-hr';
    routerState.pushed = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('has complete vi/en i18n coverage for all 18 item IDs, brief keys, command label, and zero em/en dashes', () => {
    expect(viMessages.commands.hr.action_feed).toBeTruthy();
    expect(en.commands.hr.action_feed).toBeTruthy();

    for (const id of HR_ACTION_FEED_ITEM_IDS) {
      expect(viMessages.hrEmployees.actionFeed.items[id]).toBeTruthy();
      expect(en.hrEmployees.actionFeed.items[id]).toBeTruthy();
    }
    for (const key of HR_ACTION_FEED_BRIEF_KEYS) {
      expect(viMessages.hrEmployees.actionFeed.brief[key]).toBeTruthy();
      expect(en.hrEmployees.actionFeed.brief[key]).toBeTruthy();
    }

    const serialized = JSON.stringify({
      vi: viMessages.hrEmployees.actionFeed,
      en: en.hrEmployees.actionFeed,
      viCmd: viMessages.commands.hr.action_feed,
      enCmd: en.commands.hr.action_feed,
    });
    expect(serialized).not.toMatch(/[\u2013\u2014]/u);
  });

  it('renders Vy 0 VND brief, urgency pills, 1-click target hrefs, and >=44px tap targets in vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderSsr(<HrActionFeedPanel initialData={SAMPLE_FEED} orgSlug="acme-hr" />, locale);
      expect(html).toContain('data-testid="hr-action-feed-panel"');
      expect(html).toContain('data-testid="hr-action-feed-zero-cost"');
      expect(html).toContain(locale === 'vi' ? '0đ AI' : '0 VND AI');
      expect(html).toContain('data-testid="hr-action-feed-brief-bullet"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('/o/acme-hr/hr/employees?focus=expiring');
      expect(html).toContain('/o/acme-hr/hr/employees?focus=probation');
      expect(html).toContain('/o/acme-hr/hr/declarations');
      expect(html).toContain('/o/acme-hr/hr/payroll');
      expect(html).toContain('/o/acme-hr/hr/attendance');
      expect(html).not.toMatch(/[\u2013\u2014]/u);

      const emptyHtml = renderSsr(<HrActionFeedPanel initialData={EMPTY_FEED} orgSlug="acme-hr" />, locale);
      expect(emptyHtml).toContain('data-testid="hr-action-feed-brief-empty"');
      expect(emptyHtml).toContain(
        locale === 'vi'
          ? viMessages.hrEmployees.actionFeed.briefEmpty
          : en.hrEmployees.actionFeed.briefEmpty,
      );
    }
  });

  it('switches priority bucket filter pills interactively and navigates on 1-click link click', async () => {
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={cache.current}>
          <I18nProvider>
            <HrActionFeedPanel initialData={SAMPLE_FEED} orgSlug="acme-hr" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const rowIds = () =>
      container
        .querySelectorAll('[data-testid="hr-action-feed-row"]')
        .map((n: FakeDomNode) => n.getAttribute('data-item-id'));

    // Default 'all' shows all 6 rows
    expect(rowIds()).toEqual([
      'contract-renewal-overdue',
      'probation-upcoming',
      'pli-01-window',
      'open-appraisal-cycles',
      'draft-payroll-runs',
      'pending-approvals',
    ]);

    const clickFilter = async (pill: string) => {
      const btn = container.querySelector(`[data-testid="hr-action-feed-filter-${pill}"]`);
      expect(btn).toBeTruthy();
      await act(async () => {
        clickNode(btn!);
      });
    };

    // Urgent pill ('overdue' + 'within_7d')
    await clickFilter('urgent');
    expect(rowIds()).toEqual(['contract-renewal-overdue', 'probation-upcoming']);

    // 8-15 days pill
    await clickFilter('days_8_15');
    expect(rowIds()).toEqual(['pli-01-window']);

    // 16-30 days pill
    await clickFilter('days_16_30');
    expect(rowIds()).toEqual(['open-appraisal-cycles']);

    // Attention pill ('Cần xử lý')
    await clickFilter('attention');
    expect(rowIds()).toEqual(['draft-payroll-runs', 'pending-approvals']);

    // Back to All and click first 1-click link
    await clickFilter('all');
    expect(rowIds().length).toBe(6);

    const firstLink = container.querySelector('[data-testid="hr-action-feed-link"]');
    expect(firstLink).toBeTruthy();
    await act(async () => {
      clickNode(firstLink!);
    });
    expect(routerState.pushed).toEqual(['/o/acme-hr/hr/employees?focus=expiring']);
  });
});
