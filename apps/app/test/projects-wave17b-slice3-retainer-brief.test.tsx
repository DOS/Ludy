// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17B Slice 3 (Refs #8348, Refs #8338): Unit & SSR rendering tests for:
//   - ProjectRetainerRolloverCard (tabular-nums, carry-in/carry-out, overage warning badge)
//   - ProjectBudgetHealthBriefDialog (deterministic vs Vy AI badge, scope-creep reasons, editable suggestion, Copy + Draft Invoice)
//   - ProjectBudgetCard compact "Vy đánh giá ngân sách" trigger & command label i18n registration.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectBudgetHealthBriefResult,
  ProjectBudgetSummary,
  ProjectRetainerRolloverResult,
} from '@ludy/kernel-contract';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['projects', 'finance'] as string[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules }),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'acme' }),
}));

vi.mock('@ludy/ui/components/dialog', () => {
  const pass = (tag: string) => (p: { children?: ReactNode; 'data-testid'?: string; closeLabel?: string }) =>
    createElement(tag, p['data-testid'] ? { 'data-testid': p['data-testid'] } : null, p.children);
  return {
    Dialog: (p: { open?: boolean; children?: ReactNode }) => (p.open ? createElement('div', null, p.children) : null),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
    DialogClose: pass('span'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.queryClient, errorMessage: String };
});

const { orpc } = await import('../src/lib/api.ts');
const { ProjectBudgetCard } = await import('../src/components/projects/project-budget-card.tsx');
const { ProjectRetainerRolloverCard } = await import('../src/components/projects/project-retainer-rollover-card.tsx');
const { ProjectBudgetHealthBriefDialog } = await import(
  '../src/components/projects/project-budget-health-brief-dialog.tsx'
);

const PROJECT_ID = '01900000-0000-7000-8000-000000000801';
const PARTY_ID = '01900000-0000-7000-8000-000000000802';

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={state.queryClient}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const sampleRetainerBudget: ProjectBudgetSummary = {
  billingMode: 'retainer',
  currency: 'VND',
  budgetAmount: '10000000.00',
  spentAmount: '9000000.00',
  unbilledAmount: '9000000.00',
  remainingAmount: '1000000.00',
  burnPct: '90.0',
  budgetHours: '10.00',
  hoursUsed: '9.00',
  remainingHours: '1.00',
  hoursBurnPct: '90.0',
  status: 'warning_80',
  hasBudget: true,
};

const sampleRollover: ProjectRetainerRolloverResult = {
  projectId: PROJECT_ID,
  projectName: 'Gói bảo trì định kỳ',
  billingMode: 'retainer',
  currency: 'VND',
  timeZone: 'Asia/Ho_Chi_Minh',
  months: 2,
  monthlyQuotaHours: '10.00',
  monthlyQuotaAmount: '10000000.00',
  periods: [
    {
      month: '2026-11',
      allocatedHours: '10.00',
      usedBillableHours: '7.50',
      usedNonBillableHours: '1.00',
      carryInHours: '0.00',
      netDeltaHours: '2.50',
      carryOutHours: '2.50',
      utilizationPercent: '75.0',
      allocatedAmount: '10000000.00',
      usedAmount: '7500000.00',
      carryInAmount: '0.00',
      carryOutAmount: '2500000.00',
      unbilledAmount: '0.00',
      overage: false,
    },
    {
      month: '2026-12',
      allocatedHours: '10.00',
      usedBillableHours: '14.00',
      usedNonBillableHours: '2.00',
      carryInHours: '2.50',
      netDeltaHours: '-4.00',
      carryOutHours: '-1.50',
      utilizationPercent: '140.0',
      allocatedAmount: '10000000.00',
      usedAmount: '14000000.00',
      carryInAmount: '2500000.00',
      carryOutAmount: '-1500000.00',
      unbilledAmount: '14000000.00',
      overage: true,
    },
  ],
  currentRolloverHours: '-1.50',
  currentRolloverAmount: '-1500000.00',
  overageWarning: true,
};

const sampleBrief: ProjectBudgetHealthBriefResult = {
  projectId: PROJECT_ID,
  projectName: 'Gói bảo trì định kỳ',
  clientPartyId: PARTY_ID,
  riskStatus: 'over_budget',
  aiState: 'off',
  usedAi: false,
  tainted: false,
  metrics: {
    billingMode: 'retainer',
    currency: 'VND',
    budgetAmount: '10000000.00',
    spentAmount: '14000000.00',
    invoicedAmount: '0.00',
    unbilledAmount: '14000000.00',
    burnPct: '140.0',
    budgetHours: '10.00',
    billableHours: '14.00',
    nonBillableHours: '8.00',
    totalHours: '22.00',
    hoursBurnPct: '140.0',
    nonBillableRatioPct: '36.4',
    currentRolloverHours: '-1.50',
    currentRolloverAmount: '-1500000.00',
    overageWarning: true,
    overdueTaskCount: 2,
    openTaskCount: 4,
    scopeCreepSignal: true,
    scopeCreepReasons: ['non_billable_ratio_high', 'budget_burn_high', 'overdue_tasks', 'retainer_overage'],
  },
  summaryBullets: [
    'Dự toán đã dùng 14.000.000 / 10.000.000 VND (140%) với 14 giờ tính phí.',
    'Tỷ lệ giờ không tính phí là 36,4% (8/22 giờ), còn 14.000.000 VND chưa lập hóa đơn.',
    'Dự án chạm hoặc vượt dự toán cùng 2 việc quá hạn; nên chốt phụ lục phát sinh trước khi làm tiếp.',
  ],
  narrative:
    'Dự toán đã dùng 14.000.000 / 10.000.000 VND (140%) với 14 giờ tính phí. Tỷ lệ giờ không tính phí là 36,4% (8/22 giờ), còn 14.000.000 VND chưa lập hóa đơn. Dự án chạm hoặc vượt dự toán cùng 2 việc quá hạn; nên chốt phụ lục phát sinh trước khi làm tiếp.',
  draftSuggestion:
    'Đề xuất phụ lục phát sinh cho dự án Gói bảo trì định kỳ: đã ghi 14 giờ tính phí (14.000.000 VND).',
  suggestedInvoiceRef: 'TIME-01900000-20261212',
  runMeta: {
    periodCount: 2,
    overdueTaskCount: 2,
    milestoneCount: 1,
    usedAi: false,
  },
};

describe('Wave 17B Slice 3 UI: Retainer Rollover Card & @Vy Budget Brief Dialog', () => {
  beforeEach(() => {
    state.queryClient.clear();
    state.modules = ['projects', 'finance'];
  });

  it('renders compact Vy budget review button inside ProjectBudgetCard', () => {
    const html = renderToStaticMarkup(
      wrap('vi', <ProjectBudgetCard summary={sampleRetainerBudget} canManage onOpenVyBrief={() => undefined} />),
    );
    expect(html).toContain('data-testid="project-budget-vy-brief-btn"');
    expect(html).toContain('Vy đánh giá ngân sách');
    expect(html).not.toContain('title=');
  });

  it('renders ProjectRetainerRolloverCard with tabular-nums, surplus & overage badges, and warning alert', () => {
    const key = orpc.projects.retainerRollover.queryOptions({
      input: { projectId: PROJECT_ID, months: 2, timeZone: 'Asia/Ho_Chi_Minh' },
    }).queryKey;
    state.queryClient.setQueryData(key, sampleRollover);

    const html = renderToStaticMarkup(
      wrap('vi', <ProjectRetainerRolloverCard projectId={PROJECT_ID} months={2} timeZone="Asia/Ho_Chi_Minh" />),
    );
    expect(html).toContain('data-testid="project-retainer-rollover-card"');
    expect(html).toContain('data-testid="retainer-overage-warning"');
    expect(html).toContain('data-testid="retainer-period-row-2026-11"');
    expect(html).toContain('data-testid="retainer-period-row-2026-12"');
    expect(html).toContain('Còn dư');
    expect(html).toContain('Vượt mức');
    expect(html).toContain('tabular-nums');
    expect(html).not.toContain('title=');
  });

  it('renders ProjectBudgetHealthBriefDialog with deterministic and Vy AI badges, 3 bullets, copy & draft invoice actions', () => {
    const key = orpc.projects.budgetHealthBrief.queryOptions({
      input: { projectId: PROJECT_ID, months: 6, timeZone: 'Asia/Ho_Chi_Minh', language: 'vi' },
    }).queryKey;
    state.queryClient.setQueryData(key, sampleBrief);

    const deterministicHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBudgetHealthBriefDialog
          open
          onOpenChange={() => undefined}
          slug="acme"
          projectId={PROJECT_ID}
          timeZone="Asia/Ho_Chi_Minh"
        />,
      ),
    );
    expect(deterministicHtml).toContain('data-testid="project-budget-health-brief-dialog"');
    expect(deterministicHtml).toContain('Bản chuẩn xác');
    expect(deterministicHtml).toContain('Vượt dự toán');
    expect(deterministicHtml).toContain('data-testid="vy-budget-scope-creep-alert"');
    expect(deterministicHtml).toContain('data-testid="vy-budget-summary-bullets"');
    expect(deterministicHtml).toContain('data-testid="vy-budget-suggestion-textarea"');
    expect(deterministicHtml).toContain('data-testid="vy-budget-copy-btn"');
    expect(deterministicHtml).toContain('Sao chép đề xuất');
    expect(deterministicHtml).toContain('data-testid="vy-budget-open-draft-invoice-btn"');
    expect(deterministicHtml).toContain('Mở hóa đơn nháp');
    expect(deterministicHtml).toContain('role="status"');
    expect(deterministicHtml).not.toContain('title=');

    state.queryClient.setQueryData(key, { ...sampleBrief, usedAi: true, aiState: 'used', tainted: true });
    const aiHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBudgetHealthBriefDialog
          open
          onOpenChange={() => undefined}
          slug="acme"
          projectId={PROJECT_ID}
          timeZone="Asia/Ho_Chi_Minh"
        />,
      ),
    );
    expect(aiHtml).toContain('Vy AI');
  });

  it('registers new projects.budget query labels in both vi and en catalogs', () => {
    expect(viMessages.commands.projects.budget.retainer_rollover).toBeTruthy();
    expect(viMessages.commands.projects.budget.health_inputs).toBeTruthy();
    expect(en.commands.projects.budget.retainer_rollover).toBeTruthy();
    expect(en.commands.projects.budget.health_inputs).toBeTruthy();
  });
});
