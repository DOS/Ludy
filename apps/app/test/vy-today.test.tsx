// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for vy-today.ts pure helpers and VyTodayBriefCard (#10889).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { TodayCoworkers, TodayItem } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { VyTasksRail, type TaskItem } from '../src/components/vy/vy-tasks-rail.tsx';
import { formatCompactDateTime } from '../src/lib/format.ts';
import {
  buildVyRailItems,
  groupVyRailItems,
  isZeroAmountLabel,
  isZeroDecimalAmount,
  safeTodayHref,
  safeTodayItemPath,
  timeOfDayGreetingKey,
  topBriefTodayItems,
  vyActivityItemsToVyRailItems,
} from '../src/lib/vy-today.ts';
import { HR_WATCH_ID_PREFIX } from '../src/lib/vy-hr-watches.ts';

vi.mock('../src/components/today-brief.tsx', () => ({
  TodayBrief: () => <div data-testid="today-brief-stub" />,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    const href = to.replace(/\$(\w+)/g, (_m, key: string) => params?.[key] ?? '');
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
}));

const { VyTodayBriefCard } = await import('../src/components/vy/vy-today-brief-card.tsx');

const COWORKERS: TodayCoworkers = {
  gm: 'Vy',
  finance: 'Ly',
  sales: 'Dy',
  marketing: 'Uy',
};

function makeTodayItem(over: Partial<TodayItem> & Pick<TodayItem, 'id' | 'app' | 'kind' | 'href'>): TodayItem {
  return {
    title: { key: 'finance.proposals' },
    ...over,
  };
}

describe('vy-today pure helpers (#10889)', () => {
  it('validates safe in-app TodayItem paths and rejects external/traversal URLs', () => {
    expect(safeTodayHref('/inbox')).toBe('/inbox');
    expect(safeTodayHref('/hr/employees?focus=probation')).toBe('/hr/employees?focus=probation');
    for (const bad of [
      '',
      'https://evil.example/inbox',
      '//evil.example/inbox',
      '/\\evil.example',
      '/inbox/../settings',
      '/inbox/%2e%2e/settings',
      '/inbox//double',
      '/in box',
      'javascript:alert(1)',
    ]) {
      expect(safeTodayHref(bad), bad).toBeNull();
    }
    expect(
      safeTodayItemPath('acme', makeTodayItem({ id: 'probation-ending', app: 'hr', kind: 'deadline', href: '/hr/employees' })),
    ).toBe('/acme/hr/employees?focus=probation');
  });

  it('returns top 3 actionable Today items excluding annotations and unsafe hrefs', () => {
    const items: TodayItem[] = [
      makeTodayItem({ id: 'ann', app: 'finance', kind: 'flag', severity: 'block', annotates: 'proposal', href: '/inbox' }),
      makeTodayItem({ id: 'flag-1', app: 'finance', kind: 'flag', severity: 'block', href: '/inbox/1' }),
      makeTodayItem({ id: 'prop-1', app: 'finance', kind: 'proposal', href: '/inbox/2' }),
      makeTodayItem({ id: 'msg-1', app: 'conversations', kind: 'message', href: '/social/inbox' }),
      makeTodayItem({ id: 'due-1', app: 'finance', kind: 'deadline', href: '/vat' }),
    ];
    const top = topBriefTodayItems(items, 3);
    expect(top.map((i) => i.id)).toEqual(['flag-1', 'prop-1', 'msg-1']);
  });

  it('combines, maps sections, and deduplicates Today items, user tasks, and HR watches', () => {
    const todayItems: TodayItem[] = [
      makeTodayItem({ id: 'f1', app: 'finance', kind: 'flag', severity: 'block', href: '/inbox', amount: '1250000' }),
      makeTodayItem({ id: 'p1', app: 'finance', kind: 'proposal', href: '/inbox/p1', count: 3 }),
      makeTodayItem({ id: 't-dup', app: 'projects', kind: 'deadline', href: '/tasks/task-1' }),
      makeTodayItem({ id: 'hr-dup', app: 'hr', kind: 'deadline', href: '/hr/payroll' }),
    ];
    const tasks: TaskItem[] = [
      { id: 'task-1', title: 'Duplicate Task 1', status: 'inProgress', timestamp: 'Today', sourceRecords: [], planSteps: [] },
      { id: 'task-2', title: 'Active Task 2', status: 'inProgress', timestamp: 'Today', sourceRecords: [], planSteps: [] },
      { id: 'task-3', title: 'Waiting Task 3', status: 'tracking', timestamp: 'Today', sourceRecords: [], planSteps: [] },
    ];
    const hrWatches: TaskItem[] = [
      {
        id: `${HR_WATCH_ID_PREFIX}draft-payroll`,
        title: 'Duplicate HR Payroll',
        status: 'readyForReview',
        timestamp: 'Due 2026-12-30',
        sourceRecords: [],
        planSteps: [],
        href: '/hr/payroll',
        owner: 'Ly',
      },
      {
        id: `${HR_WATCH_ID_PREFIX}probation`,
        title: 'Probation ending',
        status: 'needsInput',
        timestamp: 'Due 2026-12-25',
        sourceRecords: [],
        planSteps: [],
        href: '/hr/employees',
        owner: 'Ly',
      },
    ];

    const unified = buildVyRailItems({
      slug: 'acme',
      todayItems,
      coworkers: COWORKERS,
      tasks,
      hrWatches,
      resolveTodayTitle: (item) => `Title:${item.id}`,
      formatMoney: (amount) => `${amount} VND`,
      formatDate: (iso) => iso,
      formatDateTime: (iso) => iso,
      todayLabel: 'Today',
      dueLabel: (w) => `Due ${w}`,
    });

    // task-1 was deduplicated against todayItems; distinct HR watches sharing paths are all preserved
    expect(unified.map((i) => i.id)).toEqual([
      'today:finance:f1',
      'today:finance:p1',
      'today:hr:hr-dup',
      'today:projects:t-dup',
      'task-2',
      'task-3',
      `${HR_WATCH_ID_PREFIX}draft-payroll`,
      `${HR_WATCH_ID_PREFIX}probation`,
    ]);
    expect(unified.find((i) => i.id === 'today:finance:f1')?.owner).toBe('Ly');
    expect(unified.find((i) => i.id === 'today:finance:f1')?.amountLabel).toBe('1250000 VND');

    const allGroups = groupVyRailItems(unified, 'all');
    expect(allGroups.map((g) => g.section)).toEqual(['important', 'inProgress', 'suggested', 'tracking']);

    const suggestedOnly = groupVyRailItems(unified, 'suggested');
    expect(suggestedOnly.map((g) => g.section)).toEqual(['suggested']);
    expect(suggestedOnly[0]?.items.map((i) => i.id)).toEqual(['today:finance:p1', `${HR_WATCH_ID_PREFIX}draft-payroll`]);
  });

  it('promotes proposal items to important when a proposal annotation carries block or warn severity', () => {
    const unified = buildVyRailItems({
      slug: 'acme',
      todayItems: [
        makeTodayItem({ id: 'ann-block', app: 'finance', kind: 'flag', severity: 'block', annotates: 'proposal', href: '/inbox' }),
        makeTodayItem({ id: 'prop-1', app: 'finance', kind: 'proposal', href: '/inbox/p1' }),
      ],
      coworkers: COWORKERS,
      tasks: [],
      hrWatches: [],
      resolveTodayTitle: (item) => `Title:${item.id}`,
      formatMoney: (amount) => `${amount} VND`,
      formatDate: (iso) => iso,
      formatDateTime: (iso) => iso,
      todayLabel: 'Today',
      dueLabel: (w) => `Due ${w}`,
    });
    expect(unified).toHaveLength(1);
    expect(unified[0]?.section).toBe('important');
    expect(unified[0]?.severity).toBe('block');
  });

  it('resolves time-of-day greeting buckets cleanly', () => {
    expect(timeOfDayGreetingKey(new Date(2026, 11, 20, 9, 0))).toBe('morning');
    expect(timeOfDayGreetingKey(new Date(2026, 11, 20, 14, 0))).toBe('afternoon');
    expect(timeOfDayGreetingKey(new Date(2026, 11, 20, 20, 0))).toBe('evening');
  });
});

describe('VyTodayBriefCard SSR (#10889)', () => {
  function renderCard(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    setActiveLocale(locale);
    try {
      return renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>,
      );
    } finally {
      setActiveLocale('vi');
    }
  }

  it('renders deterministic summary and top 3 action links when AI is off or canUseVy is false', () => {
    const items: TodayItem[] = [
      makeTodayItem({ id: 'f1', app: 'finance', kind: 'flag', severity: 'block', href: '/inbox', amount: '500000' }),
      makeTodayItem({ id: 'p1', app: 'crm', kind: 'proposal', href: '/deals' }),
    ];
    const html = renderCard(
      <VyTodayBriefCard
        slug="acme"
        userName="Minh"
        orgName="Acme"
        gmName="Vy"
        canUseVy={false}
        aiOn={false}
        todayItems={items}
        coworkers={COWORKERS}
        todayPending={false}
        openTaskCount={1}
        financeOn={true}
        resolveTodayTitle={(i) => `Item ${i.id}`}
        now={new Date(2026, 11, 20, 9, 30)}
      />,
      'vi',
    );
    expect(html).toContain('Chào buổi sáng, Minh');
    expect(html).toContain('Bảng chi tiết');
    expect(html).toContain('href="/acme/overview"');
    expect(html).toContain('data-testid="vy-brief-summary"');
    expect(html).toContain('Item f1');
    expect(html).toContain('Item p1');
    expect(html).toContain('href="/acme/inbox"');
    expect(html).toContain('href="/acme/deals"');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Hỏi Dy');
  });

  it('renders compact Day-1 quickstart when org has zero items and zero open tasks', () => {
    const html = renderCard(
      <VyTodayBriefCard
        slug="acme"
        orgName="Acme"
        gmName="Vy"
        canUseVy={true}
        aiOn={true}
        todayItems={[]}
        coworkers={COWORKERS}
        todayPending={false}
        openTaskCount={0}
        financeOn={true}
        resolveTodayTitle={(i) => i.id}
        now={new Date(2026, 11, 20, 15, 0)}
      />,
      'vi',
    );
    expect(html).toContain('Chào buổi chiều, Acme');
    expect(html).toContain('data-testid="vy-brief-day1"');
    expect(html).toContain('href="/acme/guide"');
  });

  it('renders an explicit error notice instead of empty state when today.list fails', () => {
    const html = renderCard(
      <VyTodayBriefCard
        slug="acme"
        orgName="Acme"
        gmName="Vy"
        canUseVy={true}
        aiOn={false}
        todayItems={[]}
        coworkers={COWORKERS}
        todayPending={false}
        todayError={new Error('network down')}
        openTaskCount={0}
        financeOn={true}
        resolveTodayTitle={(i) => i.id}
        now={new Date(2026, 11, 20, 15, 0)}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="vy-brief-error"');
    expect(html).not.toContain('data-testid="vy-brief-day1"');
    // Error alert must stay visible outside any hidden container even when brief starts collapsed (#13266).
    expect(html).toContain('data-collapsed="true"');
    expect(html).not.toMatch(/<div[^>]*\bhidden\b[^>]*>[\s\S]*data-testid="vy-brief-error"/);
  });

  it('defaults to a compact collapsed bar and caps expanded desktop height without lg:max-h-none (#13266)', () => {
    const items: TodayItem[] = [
      makeTodayItem({ id: 'f1', app: 'finance', kind: 'flag', severity: 'block', href: '/inbox', amount: '500000' }),
    ];
    const defaultHtml = renderCard(
      <VyTodayBriefCard
        slug="acme"
        userName="Minh"
        orgName="Acme"
        gmName="Vy"
        canUseVy={true}
        aiOn={true}
        todayItems={items}
        coworkers={COWORKERS}
        todayPending={false}
        openTaskCount={1}
        financeOn={true}
        resolveTodayTitle={(i) => `Item ${i.id}`}
        now={new Date(2026, 11, 20, 9, 30)}
      />,
      'vi',
    );
    expect(defaultHtml).toContain('data-collapsed="true"');
    expect(defaultHtml).toContain('aria-expanded="false"');
    expect(defaultHtml).not.toContain('lg:max-h-none');
    expect(defaultHtml).not.toContain('lg:overflow-visible');
    expect(defaultHtml).not.toContain('data-testid="vy-brief-ai-host"');

    const expandedHtml = renderCard(
      <VyTodayBriefCard
        slug="acme"
        userName="Minh"
        orgName="Acme"
        gmName="Vy"
        canUseVy={true}
        aiOn={true}
        todayItems={items}
        coworkers={COWORKERS}
        todayPending={false}
        openTaskCount={1}
        financeOn={true}
        resolveTodayTitle={(i) => `Item ${i.id}`}
        now={new Date(2026, 11, 20, 9, 30)}
        collapsed={false}
      />,
      'vi',
    );
    expect(expandedHtml).toContain('data-collapsed="false"');
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain('max-h-[28vh]');
    expect(expandedHtml).toContain('overflow-y-auto');
    expect(expandedHtml).not.toContain('lg:max-h-none');
    expect(expandedHtml).toContain('data-testid="vy-brief-ai-host"');
  });

  it('renders a reserved-height skeleton while todayPending is true instead of Day-1 empty flash (#13280)', () => {
    const html = renderCard(
      <VyTodayBriefCard
        slug="acme"
        gmName="Vy"
        canUseVy={true}
        aiOn={false}
        todayItems={[]}
        coworkers={COWORKERS}
        todayPending={true}
        openTaskCount={0}
        financeOn={true}
        resolveTodayTitle={(i) => i.id}
        now={new Date(2026, 11, 20, 9, 0)}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="vy-brief-skeleton"');
    expect(html).toContain('min-h-28');
    expect(html).not.toContain('data-testid="vy-brief-day1"');
  });

  it('preserves HR focus query params when mapping today_signal items from vy.activity.list (#13279)', () => {
    const railItems = vyActivityItemsToVyRailItems({
      slug: 'acme',
      items: [
        {
          id: 'today:hr:probation-ending',
          subjectType: 'today_signal',
          subjectId: 'probation-ending',
          group: 'active',
          lifecycleStatus: 'needs_attention',
          title: 'hr.probationEnding',
          titleKey: 'hr.probationEnding',
          coworkerKey: 'finance',
          coworkerName: 'Ly',
          severity: 'warn',
          amount: null,
          currency: null,
          dueAt: null,
          updatedAt: '2026-12-27T08:00:00Z',
          hasProposal: false,
          proposalId: null,
          taskId: null,
          linkedThreadId: null,
          deepLink: '/hr/employees',
          inspectable: false,
        },
        {
          id: 'today:hr:contracts-expiring',
          subjectType: 'today_signal',
          subjectId: 'contracts-expiring',
          group: 'active',
          lifecycleStatus: 'needs_attention',
          title: 'hr.contractsExpiring',
          titleKey: 'hr.contractsExpiring',
          coworkerKey: 'finance',
          coworkerName: 'Ly',
          severity: 'warn',
          amount: null,
          currency: null,
          dueAt: null,
          updatedAt: '2026-12-27T08:00:00Z',
          hasProposal: false,
          proposalId: null,
          taskId: null,
          linkedThreadId: null,
          deepLink: '/hr/employees',
          inspectable: false,
        },
      ],
      resolveTodayTitleKey: (key) => key,
      resolveHrWatchTitleKey: (key) => key,
      formatMoney: (amount) => amount,
      formatDate: (iso) => iso,
      formatDateTime: (iso) => iso,
      todayLabel: 'Hom nay',
      dueLabel: (d) => d,
    });
    expect(railItems.map((r) => r.href)).toEqual([
      '/acme/hr/employees?focus=probation',
      '/acme/hr/employees?focus=expiring',
    ]);
  });

  it('defensively drops redundant unanswered summary and groups duplicate generic Facebook rows (#13663)', () => {
    const railItems = vyActivityItemsToVyRailItems({
      slug: 'acme',
      items: [
        {
          id: 'today:conversations:unanswered',
          subjectType: 'today_signal',
          subjectId: 'unanswered',
          group: 'active',
          lifecycleStatus: 'needs_attention',
          title: 'conversations.unanswered',
          titleKey: 'conversations.unanswered',
          titleParams: { count: 4 },
          coworkerKey: 'sales',
          coworkerName: 'Dy',
          severity: null,
          amount: null,
          currency: null,
          dueAt: null,
          updatedAt: '2026-12-29T08:34:00Z',
          count: 4,
          hasProposal: false,
          proposalId: null,
          taskId: null,
          linkedThreadId: null,
          deepLink: '/social/inbox?status=new',
          inspectable: false,
        },
        ...[1, 2, 3].map((n) => ({
          id: `today:conversations:conversation:fb-${n}`,
          subjectType: 'today_signal' as const,
          subjectId: `conversation:fb-${n}`,
          group: 'active' as const,
          lifecycleStatus: 'needs_attention' as const,
          title: 'conversations.oneUnanswered',
          titleKey: 'conversations.oneUnanswered',
          titleParams: { provider: 'facebook_page' },
          coworkerKey: 'sales' as const,
          coworkerName: 'Dy',
          severity: null,
          amount: null,
          currency: null,
          dueAt: null,
          updatedAt: '2026-12-29T08:34:00Z',
          hasProposal: false,
          proposalId: null,
          taskId: null,
          linkedThreadId: null,
          deepLink: `/social/inbox?c=fb-${n}`,
          inspectable: false,
        })),
        {
          id: 'today:conversations:conversation:zalo-1',
          subjectType: 'today_signal',
          subjectId: 'conversation:zalo-1',
          group: 'active',
          lifecycleStatus: 'needs_attention',
          title: 'conversations.oneUnanswered',
          titleKey: 'conversations.oneUnanswered',
          titleParams: { provider: 'zalo_oa' },
          coworkerKey: 'sales',
          coworkerName: 'Dy',
          severity: null,
          amount: null,
          currency: null,
          dueAt: null,
          updatedAt: '2026-12-29T08:34:00Z',
          hasProposal: false,
          proposalId: null,
          taskId: null,
          linkedThreadId: null,
          deepLink: '/social/inbox?c=zalo-1',
          inspectable: false,
        },
      ],
      resolveTodayTitleKey: (key, params) => `${key}:${String(params?.provider ?? '')}:${String(params?.count ?? 1)}`,
      resolveHrWatchTitleKey: (key) => key,
      formatMoney: (amount) => amount,
      formatDate: (iso) => iso,
      formatDateTime: (iso) => iso,
      todayLabel: 'Today',
      dueLabel: (d) => d,
    });

    expect(railItems).toHaveLength(2);
    expect(railItems[0]).toMatchObject({
      id: 'today:conversations:channel:facebook_page',
      count: 3,
      title: 'conversations.channelUnanswered.facebook_page::3',
      href: '/acme/social/inbox?status=new',
    });
    expect(railItems[1]).toMatchObject({
      id: 'today:conversations:conversation:zalo-1',
      href: '/acme/social/inbox?c=zalo-1',
    });

    // Distinct unknown providers sharing channelUnanswered.other never collapse into one bucket.
    const unknownProviders = vyActivityItemsToVyRailItems({
      slug: 'acme',
      items: ['sandbox', 'custom_x'].map((provider) => ({
        id: `today:conversations:channel:${provider}`,
        subjectType: 'today_signal' as const,
        subjectId: `channel:${provider}`,
        group: 'active' as const,
        lifecycleStatus: 'needs_attention' as const,
        title: 'conversations.channelUnanswered.other',
        titleKey: 'conversations.channelUnanswered.other',
        titleParams: { count: 2 },
        coworkerKey: 'sales' as const,
        coworkerName: 'Dy',
        severity: null,
        amount: null,
        currency: null,
        dueAt: null,
        updatedAt: '2026-12-29T08:34:00Z',
        count: 2,
        hasProposal: false,
        proposalId: null,
        taskId: null,
        linkedThreadId: null,
        deepLink: `/social/inbox?status=new`,
        inspectable: false,
      })),
      resolveTodayTitleKey: (key, params) => `${key}:${String(params?.count ?? 1)}`,
      resolveHrWatchTitleKey: (key) => key,
      formatMoney: (amount) => amount,
      formatDate: (iso) => iso,
      formatDateTime: (iso) => iso,
      todayLabel: 'Today',
      dueLabel: (d) => d,
    });
    expect(unknownProviders.map((r) => r.id)).toEqual([
      'today:conversations:channel:sandbox',
      'today:conversations:channel:custom_x',
    ]);
  });

  it('uses date-only format for non-message deadlines with T00:00:00+07:00 and date-time format for conversation messages (#13663)', () => {
    const unified = buildVyRailItems({
      slug: 'acme',
      todayItems: [
        makeTodayItem({
          id: 'deadline-1',
          app: 'finance',
          kind: 'deadline',
          href: '/vat',
          dueAt: '2026-12-29T00:00:00+07:00',
        }),
        makeTodayItem({
          id: 'channel:facebook_page',
          app: 'conversations',
          kind: 'message',
          href: '/social/inbox?status=new',
          dueAt: '2026-12-29T08:34:00Z',
        }),
        makeTodayItem({
          id: 'wake-reply-window',
          app: 'conversations',
          kind: 'deadline',
          title: { key: 'wake.replyWindow', params: { count: 2, plus: '', hours: 3 } },
          href: '/social/inbox?status=new',
          dueAt: '2026-12-29T10:15:00Z',
        }),
        // Two distinct non-conversation signals sharing key, params, amount, and list-level href stay separate.
        makeTodayItem({
          id: 'signal-bank-a',
          app: 'finance',
          kind: 'flag',
          severity: 'warn',
          title: { key: 'signals.supplierBankChanged', params: { days: 1 } },
          amount: '5000000',
          href: '/inbox',
        }),
        makeTodayItem({
          id: 'signal-bank-b',
          app: 'finance',
          kind: 'flag',
          severity: 'warn',
          title: { key: 'signals.supplierBankChanged', params: { days: 1 } },
          amount: '5000000',
          href: '/inbox',
        }),
      ],
      coworkers: COWORKERS,
      tasks: [],
      hrWatches: [],
      resolveTodayTitle: (item) => item.id,
      formatMoney: (amount) => amount,
      formatDate: (iso) => `DATE:${iso.slice(0, 10)}`,
      formatDateTime: (iso) => `DT:${iso}`,
      todayLabel: 'Today',
      dueLabel: (w) => `Due ${w}`,
    });
    expect(unified.find((i) => i.id === 'today:finance:deadline-1')?.timestamp).toBe('Due DATE:2026-12-29');
    expect(unified.find((i) => i.id === 'today:conversations:channel:facebook_page')?.timestamp).toBe('Due DT:2026-12-29T08:34:00Z');
    expect(unified.find((i) => i.id === 'today:conversations:wake-reply-window')?.timestamp).toBe('Due DT:2026-12-29T10:15:00Z');
    expect(unified.filter((i) => i.id.startsWith('today:finance:signal-bank-'))).toHaveLength(2);

    const fromActivity = vyActivityItemsToVyRailItems({
      slug: 'acme',
      items: [
        {
          id: 'today:finance:deadline-1',
          subjectType: 'today_signal',
          subjectId: 'deadline-1',
          group: 'active',
          lifecycleStatus: 'needs_attention',
          title: 'finance.vatDue',
          titleKey: 'finance.vatDue',
          coworkerKey: 'finance',
          coworkerName: 'Ly',
          severity: 'warn',
          amount: null,
          currency: null,
          dueAt: '2026-12-29T00:00:00+07:00',
          updatedAt: '2026-12-29T00:00:00+07:00',
          hasProposal: false,
          proposalId: null,
          taskId: null,
          linkedThreadId: null,
          deepLink: '/vat',
          inspectable: false,
        },
        {
          id: 'today:conversations:channel:facebook_page',
          subjectType: 'today_signal',
          subjectId: 'channel:facebook_page',
          group: 'active',
          lifecycleStatus: 'needs_attention',
          title: 'conversations.channelUnanswered.facebook_page',
          titleKey: 'conversations.channelUnanswered.facebook_page',
          titleParams: { count: 3 },
          coworkerKey: 'sales',
          coworkerName: 'Dy',
          severity: null,
          amount: null,
          currency: null,
          dueAt: '2026-12-29T08:34:00Z',
          updatedAt: '2026-12-29T08:34:00Z',
          count: 3,
          hasProposal: false,
          proposalId: null,
          taskId: null,
          linkedThreadId: null,
          deepLink: '/social/inbox?status=new',
          inspectable: false,
        },
      ],
      resolveTodayTitleKey: (key) => key,
      resolveHrWatchTitleKey: (key) => key,
      formatMoney: (amount) => amount,
      formatDate: (iso) => `DATE:${iso.slice(0, 10)}`,
      formatDateTime: (iso) => `DT:${iso}`,
      todayLabel: 'Today',
      dueLabel: (w) => `Due ${w}`,
    });
    expect(fromActivity.find((i) => i.id === 'today:finance:deadline-1')?.timestamp).toBe('Due DATE:2026-12-29');
    expect(fromActivity.find((i) => i.id === 'today:conversations:channel:facebook_page')?.timestamp).toBe('Due DT:2026-12-29T08:34:00Z');
  });

  it('hides zero amounts and formats compact rail timestamps (#13663)', () => {
    expect(isZeroDecimalAmount('0')).toBe(true);
    expect(isZeroDecimalAmount('0.00')).toBe(true);
    expect(isZeroDecimalAmount('0.0000')).toBe(true);
    expect(isZeroDecimalAmount('-0.00')).toBe(true);
    expect(isZeroDecimalAmount('0.01')).toBe(false);
    expect(isZeroDecimalAmount('1250000')).toBe(false);
    expect(isZeroAmountLabel('0 đ')).toBe(true);
    expect(isZeroAmountLabel('0 ₫')).toBe(true);
    expect(isZeroAmountLabel('$0.00')).toBe(true);
    expect(isZeroAmountLabel('0.00')).toBe(true);
    expect(isZeroAmountLabel('₫')).toBe(true);
    expect(isZeroAmountLabel('N/A')).toBe(true);
    expect(isZeroAmountLabel('1.250.000 ₫')).toBe(false);
    expect(isZeroAmountLabel('$0.01')).toBe(false);

    const unified = buildVyRailItems({
      slug: 'acme',
      todayItems: [
        makeTodayItem({ id: 'zero', app: 'finance', kind: 'proposal', href: '/inbox/0', amount: '0.00' }),
        makeTodayItem({ id: 'nonzero', app: 'finance', kind: 'proposal', href: '/inbox/1', amount: '500000' }),
      ],
      coworkers: COWORKERS,
      tasks: [],
      hrWatches: [],
      resolveTodayTitle: (item) => `Title:${item.id}`,
      formatMoney: (amount) => `${amount} đ`,
      formatDate: (iso) => iso,
      formatDateTime: (iso) => iso,
      todayLabel: 'Today',
      dueLabel: (w) => w,
    });
    expect(unified.find((i) => i.id === 'today:finance:zero')?.amountLabel).toBeUndefined();
    expect(unified.find((i) => i.id === 'today:finance:nonzero')?.amountLabel).toBe('500000 đ');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-30T10:00:00.000Z'));
      expect(formatCompactDateTime('2026-12-29T08:34:00.000Z', 'vi')).toMatch(/^\d{2}\/\d{2} \d{2}:\d{2}$/);
      expect(formatCompactDateTime('2026-12-29T08:34:00.000Z', 'en')).toMatch(/^\d{2}\/\d{2} \d{2}:\d{2}$/);
      expect(formatCompactDateTime('2025-12-29T08:34:00.000Z', 'vi')).toMatch(/^\d{2}\/\d{2}\/25 \d{2}:\d{2}$/);
      expect(formatCompactDateTime(null, 'vi')).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders clean 2-line VyTasksRail rows without Dy chuẩn bị, status badges, or 0 đ clutter (#13663)', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <I18nProvider>
        <VyTasksRail
          filter="all"
          onFilterChange={() => undefined}
          items={[
            {
              id: 'today:conversations:channel:facebook_page',
              source: 'today',
              section: 'important',
              title: '5 khách trên Facebook đang chờ bạn trả lời',
              subtitle: 'Facebook (5)',
              status: 'needsInput',
              lifecycleStatus: 'needs_attention',
              timestamp: '29/12 15:34',
              owner: 'Dy',
              count: 5,
              amountLabel: '0 đ',
            },
            {
              id: 'prop-1',
              source: 'proposal',
              section: 'important',
              title: 'Duyệt đề xuất thanh toán',
              status: 'readyForReview',
              lifecycleStatus: 'ready_for_review',
              timestamp: '29/12 16:00',
              owner: 'Ly',
              amountLabel: '1.250.000 ₫',
            },
          ]}
        />
      </I18nProvider>,
    );
    expect(html).not.toContain('Dy chuẩn bị');
    expect(html).not.toContain('Ly chuẩn bị');
    expect(html).not.toContain('data-testid="vy-rail-task-owner"');
    expect(html).not.toContain('data-testid="vy-rail-status-badge"');
    expect(html).not.toContain('0 đ');
    expect(html).toContain('data-testid="vy-rail-item-count"');
    expect(html).toContain('5 khách trên Facebook đang chờ bạn trả lời');
    expect(html).toContain('29/12 15:34 · Facebook (5)');
    expect(html).toContain('Chờ duyệt · 29/12 16:00 · 1.250.000 ₫');
  });
});
