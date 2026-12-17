// SPDX-License-Identifier: AGPL-3.0-only
// Wave 25 Slice 2 (#9541, Refs #9538): UI rendering tests for:
//   - ProjectBudgetHealthBriefDialog manager cost/margin/runway grid vs non-manager omission (vi & en)
//   - ProjectAutomationStudio budget.threshold_crossed trigger option & SME recipe card.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectBudgetHealthBriefResult } from '@ludy/kernel-contract';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['projects', 'finance'] as string[],
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v,
    time: (v: string) => v.slice(11, 16),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    money: (v: string | null | undefined) => v ?? '0',
    decimal: (v: number | string) => String(v),
  }),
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
const { ProjectBudgetHealthBriefDialog } = await import(
  '../src/components/projects/project-budget-health-brief-dialog.tsx'
);
const { ProjectAutomationStudio } = await import('../src/components/project-automation-studio.tsx');

const PROJECT_ID = '01900000-0000-7000-8000-000000000951';

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={state.queryClient}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const managerBrief: ProjectBudgetHealthBriefResult = {
  projectId: PROJECT_ID,
  projectName: 'Dự án Agency W25',
  clientPartyId: null,
  riskStatus: 'over_budget',
  aiState: 'off',
  usedAi: false,
  tainted: false,
  metrics: {
    billingMode: 'fixed_fee',
    currency: 'VND',
    budgetAmount: '10000000.00',
    spentAmount: '4000000.00',
    invoicedAmount: '0.00',
    unbilledAmount: '4000000.00',
    burnPct: '40.0',
    budgetHours: '40.00',
    billableHours: '10.00',
    nonBillableHours: '5.00',
    totalHours: '15.00',
    hoursBurnPct: '25.0',
    nonBillableRatioPct: '33.3',
    currentRolloverHours: null,
    currentRolloverAmount: null,
    overageWarning: false,
    overdueTaskCount: 1,
    openTaskCount: 4,
    scopeCreepSignal: true,
    scopeCreepReasons: ['non_billable_ratio_high', 'overdue_tasks'],
    laborCostAmount: '4000000.0000',
    expenseTotalAmount: '8000000.0000',
    totalActualCostAmount: '12000000.0000',
    grossMarginAmount: '-2000000.0000',
    grossMarginPct: '-20.0',
    weeklyBurnRateAmount: '6000000.0000',
    estimatedRunwayWeeks: '0.0',
    marginStatus: 'negative',
  },
  summaryBullets: [
    'Dự toán đã dùng 4.000.000 / 10.000.000 VND (40%) với 10 giờ tính phí. Chi phí thực tế 12.000.000 VND (nhân công 4.000.000, chi phí ngoài giờ công 8.000.000).',
    'Biên lợi nhuận gộp -2.000.000 VND (-20%, tốc độ chi 6.000.000 VND/tuần, còn 0 tuần); giờ không tính phí 33,3%, chưa lập hóa đơn 4.000.000 VND.',
    'Biên lợi nhuận đang âm (-20%) cùng 1 việc quá hạn; cần rà soát chi phí phát sinh và chốt phụ lục hoặc hóa đơn nháp trước khi làm tiếp.',
  ],
  narrative: 'Biên lợi nhuận đang âm (-20%).',
  draftSuggestion: 'Đề xuất phụ lục phát sinh cho dự án Dự án Agency W25.',
  suggestedInvoiceRef: 'TIME-01900000-20261217',
  runMeta: { periodCount: 6, overdueTaskCount: 1, milestoneCount: 0, usedAi: false },
};

describe('Wave 25 Slice 2 UI: @Vy Margin Brief Dialog & Budget Threshold Automation Studio (#9541)', () => {
  beforeEach(() => {
    state.queryClient.clear();
  });

  it('renders labor cost, actual expenses, gross margin %, and runway for managers and hides them for non-managers', () => {
    const viKey = orpc.projects.budgetHealthBrief.queryOptions({
      input: { projectId: PROJECT_ID, months: 6, timeZone: 'Asia/Ho_Chi_Minh', language: 'vi' },
    }).queryKey;
    state.queryClient.setQueryData(viKey, managerBrief);

    const managerHtml = renderToStaticMarkup(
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
    expect(managerHtml).toContain('data-testid="vy-budget-margin-section"');
    expect(managerHtml).toContain('data-testid="vy-brief-labor-cost"');
    expect(managerHtml).toContain('4.000.000 VND');
    expect(managerHtml).toContain('data-testid="vy-brief-expenses"');
    expect(managerHtml).toContain('8.000.000 VND');
    expect(managerHtml).toContain('data-testid="vy-brief-gross-margin"');
    expect(managerHtml).toContain('-2.000.000 VND');
    expect(managerHtml).toContain('-20%');
    expect(managerHtml).toContain('data-testid="vy-brief-runway"');
    expect(managerHtml).toContain('0 tuần');
    expect(managerHtml).toContain('Âm biên');
    expect(managerHtml).not.toContain('\u2014');

    // Non-manager payload omits internal cost/margin fields -> margin section must not render.
    const {
      laborCostAmount: _lc,
      expenseTotalAmount: _ex,
      totalActualCostAmount: _tc,
      grossMarginAmount: _gm,
      grossMarginPct: _gp,
      weeklyBurnRateAmount: _wb,
      estimatedRunwayWeeks: _rw,
      marginStatus: _ms,
      ...nonManagerMetrics
    } = managerBrief.metrics;
    state.queryClient.setQueryData(viKey, { ...managerBrief, metrics: nonManagerMetrics });

    const memberHtml = renderToStaticMarkup(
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
    expect(memberHtml).not.toContain('data-testid="vy-budget-margin-section"');
    expect(memberHtml).not.toContain('data-testid="vy-brief-labor-cost"');
  });

  it('surfaces budget.threshold_crossed trigger option and ready-made SME template in ProjectAutomationStudio', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectAutomationStudio
          orgSlug="acme"
          projectId={PROJECT_ID}
          canManage
          canWrite
          columns={[]}
          labels={[]}
          members={[]}
          cycles={[]}
          customFields={[]}
          milestones={[]}
        />,
      ),
    );
    expect(html).toContain('value="budget.threshold_crossed"');
    expect(html).toContain('Khi vượt ngưỡng ngân sách / biên lợi nhuận âm');
    expect(html).toContain('data-testid="automation-template-card-budget_threshold_alert"');
    expect(html).toContain('Cảnh báo vượt 80% ngân sách / biên lợi nhuận âm');
    // Default starter template must stay manager-private (notify_member project_owner only, no pre-filled create_task).
    const sliceTemplateCard = (markup: string, templateId: string): string => {
      const marker = `data-testid="automation-template-card-${templateId}"`;
      const start = markup.indexOf(marker);
      expect(start).toBeGreaterThan(-1);
      const nextCard = markup.indexOf('data-testid="automation-template-card-', start + marker.length);
      const sectionEnd = markup.indexOf('</section>', start);
      const end = nextCard > -1 && nextCard < sectionEnd ? nextCard : sectionEnd;
      expect(end).toBeGreaterThan(start);
      return markup.slice(start, end);
    };

    const cardHtml = sliceTemplateCard(html, 'budget_threshold_alert');
    expect(cardHtml).toContain('báo riêng cho chủ dự án');
    expect(cardHtml).toContain('báo chủ dự án');
    expect(cardHtml).not.toContain('Rà soát chi phí vượt ngưỡng');
    expect(cardHtml).not.toContain('tạo việc');

    // Verify EN template card and both vi/en budget create_task visibility notes are present and em-dash free.
    const enHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectAutomationStudio
          orgSlug="acme"
          projectId={PROJECT_ID}
          canManage
          canWrite
          columns={[]}
          labels={[]}
          members={[]}
          cycles={[]}
          customFields={[]}
          milestones={[]}
        />,
      ),
    );
    const enCardHtml = sliceTemplateCard(enHtml, 'budget_threshold_alert');
    expect(enCardHtml).toContain('privately notify the project owner');
    expect(enCardHtml).toContain('notify project owner');
    expect(enCardHtml).not.toContain('create task');
    expect(enCardHtml).not.toContain('\u2014');

    for (const locale of ['vi', 'en'] as const) {
      const note = catalog(locale).projects.automations.form.budgetCreateTaskVisibilityNote;
      expect(typeof note).toBe('string');
      expect(note.length).toBeGreaterThan(0);
      expect(note).not.toContain('\u2014');
    }
  });
});
