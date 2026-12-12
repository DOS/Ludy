// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17E Slice 3 (Refs #8341): UI SSR & rendering unit tests for @Vy Monday Portfolio Executive Brief dialog
// and Portfolio toolbar trigger. Verifies VI/EN i18n, deterministic vs Vy AI tainted badge, valid semantic KPI cards
// (zero <dl>), editable markdown brief, Copy / Save-as-Note / Share-to-Comms controls, viewer read-only state,
// and accessible focusable table region in ProjectPortfolioView.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectPortfolioExecutiveBriefResult,
  ProjectPortfolioItem,
  ProjectPortfolioOverviewResult,
} from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input],
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: queryClientState.current,
    errorMessage: String,
  };
});

vi.mock('../src/components/notes-panel.tsx', () => ({
  notesInstalled: () => true,
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogClose: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  DialogContent: ({
    children,
    closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [k: string]: unknown;
  }) => (
    <div role="dialog" data-close-label={closeLabel} {...(rest as object)}>
      {children}
    </div>
  ),
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogTrigger: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({
    to,
    params: _params,
    search: _search,
    children,
    ...rest
  }: {
    to: string;
    params?: unknown;
    search?: unknown;
    children: ReactNode;
    [k: string]: unknown;
  }) => (
    <a href={to} {...(rest as object)}>
      {children}
    </a>
  ),
}));

const { ProjectPortfolioBriefDialog } = await import(
  '../src/components/projects/project-portfolio-brief-dialog.tsx'
);
const { ProjectPortfolioView } = await import(
  '../src/components/projects/project-portfolio-view.tsx'
);

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const SAMPLE_PROJECT: ProjectPortfolioItem = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Triển khai ERP SME',
  description: null,
  ownerUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  ownerName: 'Nguyễn Minh An',
  status: 'active',
  visibility: 'org',
  startOn: '2026-07-01',
  targetOn: '2026-09-30',
  derivedStartOn: null,
  derivedTargetOn: null,
  healthStatus: 'at_risk',
  totalTasks: 8,
  completedTasks: 4,
  inProgressTasks: 3,
  overdueTasks: 2,
  completionPct: 50,
  milestones: [
    {
      id: 'm1111111-1111-4111-8111-111111111111',
      name: 'Chốt dữ liệu tồn kho',
      dueOn: '2026-07-10',
      completedAt: null,
      status: 'open',
    },
  ],
  budgetSummary: null,
  canManage: true,
  canWrite: true,
  updatedAt: '2026-07-13T00:00:00.000Z',
};

const SAMPLE_OVERVIEW: ProjectPortfolioOverviewResult = {
  asOfDate: '2026-07-13',
  projects: [SAMPLE_PROJECT],
  owners: [{ userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', displayName: 'Nguyễn Minh An', email: null }],
  workload: [],
  totals: {
    projectCount: 1,
    onTrackCount: 0,
    atRiskCount: 1,
    offTrackCount: 0,
    unsetHealthCount: 0,
    totalTasks: 8,
    completedTasks: 4,
    overdueTasks: 2,
  },
  canWrite: true,
  truncated: false,
};

const DETERMINISTIC_BRIEF: ProjectPortfolioExecutiveBriefResult = {
  asOfDate: '2026-07-13',
  language: 'vi',
  aiState: 'off',
  source: 'deterministic',
  tainted: false,
  title: 'Bản tin điều hành danh mục dự án (13/07/2026)',
  bullets: [
    'Toàn cảnh danh mục (13/07/2026): 1 dự án trong phạm vi (0 đúng tiến độ, 1 có rủi ro, 0 chậm tiến độ, 0 chưa đánh giá).',
    'Áp lực tiến độ: 2 việc quá hạn và 1 mốc trễ hạn.',
    'Dự án cần rà soát ưu tiên: "Triển khai ERP SME" (Có rủi ro, hoàn thành 50%, 2 quá hạn).',
    'Cảnh báo ngân sách: chưa có dự án nào chạm hoặc vượt ngưỡng 80% ngân sách.',
    'Điểm nghẽn tải công việc: cân đối đầu việc cho Nguyễn Minh An.',
  ],
  markdown:
    '# Bản tin điều hành danh mục dự án (13/07/2026)\n\n- Toàn cảnh danh mục (13/07/2026): 1 dự án trong phạm vi.\n- Áp lực tiến độ: 2 việc quá hạn và 1 mốc trễ hạn.',
  counts: {
    totalProjects: 1,
    onTrackCount: 0,
    atRiskCount: 1,
    offTrackCount: 0,
    unsetHealthCount: 0,
    totalOverdueTasks: 2,
    slippingMilestoneCount: 1,
  },
  attentionProjects: [],
  overloadedMembers: [],
  includesPrivateProjects: false,
  canWrite: true,
  truncated: false,
};

describe('Wave 17E Slice 3: @Vy Monday Portfolio Executive Brief UI (Refs #8341)', () => {
  it('renders Portfolio toolbar Vy brief trigger and accessible scrollable table region', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortfolioView
          slug="acme"
          data={SAMPLE_OVERVIEW}
          isPending={false}
          error={null}
          isFetching={false}
          refetch={() => {}}
          healthFilter="all"
          ownerFilter=""
          search=""
          includeArchived={false}
          onHealthFilterChange={() => {}}
          onOwnerFilterChange={() => {}}
          onSearchChange={() => {}}
          onIncludeArchivedChange={() => {}}
        />,
      ),
    );
    expect(html).toContain('data-testid="portfolio-vy-brief-trigger"');
    expect(html).toContain('Vy tóm tắt tuần');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('role="region"');
    expect(html).toContain('Bảng tổng hợp danh mục nhiều dự án');
    // WCAG 2.5.3 (label-content-name-mismatch): schedule trigger keeps visible date inside accessible name via sr-only prefix.
    expect(html).toContain(`data-testid="portfolio-schedule-trigger-${SAMPLE_PROJECT.id}"`);
    expect(html).not.toContain(`aria-label="Chỉnh lịch cho dự án ${SAMPLE_PROJECT.name}"`);
    expect(html).toContain(`Chỉnh lịch cho dự án ${SAMPLE_PROJECT.name}: `);
  });

  it('renders deterministic brief dialog in Vietnamese with editable draft, KPI cards (no dl), and 3 human actions', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortfolioBriefDialog
          slug="acme"
          open={true}
          onOpenChange={() => {}}
          includeArchived={false}
          projects={[SAMPLE_PROJECT]}
          initialBrief={DETERMINISTIC_BRIEF}
        />,
      ),
    );
    expect(html).toContain('data-testid="portfolio-brief-dialog"');
    expect(html).toContain('data-close-label="Đóng"');
    expect(html).toContain('Tổng hợp từ dữ liệu');
    expect(html).toContain('data-testid="portfolio-brief-state-notice"');
    expect(html).not.toContain('<dl');
    expect(html).toContain('data-testid="portfolio-brief-kpi-projects"');
    expect(html).toContain('data-testid="portfolio-brief-title-input"');
    expect(html).toContain('data-testid="portfolio-brief-markdown-textarea"');
    expect(html).toContain('data-testid="portfolio-brief-copy-btn"');
    expect(html).toContain('data-testid="portfolio-brief-save-note-btn"');
    expect(html).toContain('data-testid="portfolio-brief-share-comms-toggle"');
    expect(html).not.toContain('\u2014');
  });

  it('renders Vy AI tainted notice in English and hides write actions for viewer', () => {
    const aiViewerBrief: ProjectPortfolioExecutiveBriefResult = {
      ...DETERMINISTIC_BRIEF,
      language: 'en',
      aiState: 'used',
      source: 'ai',
      tainted: true,
      canWrite: false,
    };
    const html = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectPortfolioBriefDialog
          slug="acme"
          open={true}
          onOpenChange={() => {}}
          includeArchived={false}
          projects={[{ ...SAMPLE_PROJECT, canWrite: false }]}
          initialBrief={aiViewerBrief}
        />,
      ),
    );
    expect(html).toContain('Vy AI');
    expect(html).toContain('data-testid="portfolio-brief-tainted-notice"');
    expect(html).toContain('data-testid="portfolio-brief-copy-btn"');
    expect(html).not.toContain('data-testid="portfolio-brief-save-note-btn"');
    expect(html).not.toContain('data-testid="portfolio-brief-share-comms-toggle"');
  });

  it('surfaces private-project notice from server includesPrivateProjects even when client table is filtered empty', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortfolioBriefDialog
          slug="acme"
          open={true}
          onOpenChange={() => {}}
          includeArchived={false}
          projects={[]}
          initialBrief={{ ...DETERMINISTIC_BRIEF, includesPrivateProjects: true }}
        />,
      ),
    );
    expect(html).toContain('data-testid="portfolio-brief-private-notice"');
  });
});
