// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectVisibility, ProjectWeeklyStatus as ProjectWeeklyStatusData } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const queryHolder = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryHolder.current = new QC();
  return {
    orpc: {
      projects: { key: () => [['projects']] },
      tasks: { key: () => [['tasks']] },
    },
    client: {},
    queryClient: queryHolder.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const {
  ProjectWeeklyStatus,
  buildWeeklyStatusDraftSeed,
  projectWeeklyStatusQueryKey,
  updateWeeklyStatusDraftBody,
  weeklyStatusShareSuccessKey,
} = await import('../src/components/project-weekly-status.tsx');
const { refreshProjectQueries } = await import('../src/components/project-task-dialog.tsx');

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';

function fixture(overrides: Partial<ProjectWeeklyStatusData> = {}): ProjectWeeklyStatusData {
  return {
    ai: 'used',
    project: { id: PROJECT_ID, name: 'Ra mắt Q4', status: 'active' },
    window: { from: '2026-11-10', to: '2026-11-16', nextFrom: '2026-11-17', nextTo: '2026-11-23', timeZone: 'Asia/Ho_Chi_Minh' },
    counts: { totalVisible: 6, doneThisWeek: 2, overdue: 1, waiting: 1, dueNextWeek: 2 },
    tasks: {
      doneThisWeek: [
        { id: '22222222-2222-4222-8222-222222222201', title: 'Chốt bảng giá', tainted: false, status: 'done', due: '2026-11-12T03:00:00.000Z', commentCount: 2, latestComment: 'Đã ký duyệt.' },
      ],
      overdue: [
        { id: '22222222-2222-4222-8222-222222222202', title: 'Kiểm tra hợp đồng', tainted: false, status: 'in_progress', due: '2026-11-08T03:00:00.000Z', commentCount: 0, latestComment: null },
      ],
      waiting: [
        { id: '22222222-2222-4222-8222-222222222203', title: 'Chờ khách duyệt mẫu', tainted: false, status: 'waiting', due: null, commentCount: 0, latestComment: null },
      ],
      dueNextWeek: [
        { id: '22222222-2222-4222-8222-222222222204', title: 'Họp tổng kết', tainted: false, status: 'todo', due: '2026-11-20T03:00:00.000Z', commentCount: 0, latestComment: null },
      ],
    },
    hiddenByEntityCount: 0,
    sentences: [
      'Tuần này dự án hoàn thành 2 việc gồm Chốt bảng giá.',
      'Hiện có 1 việc quá hạn là Kiểm tra hợp đồng.',
      'Tuần tới có 2 việc đến hạn gồm Họp tổng kết.',
    ],
    truncated: false,
    ...overrides,
  };
}

function renderCard({
  locale = 'vi',
  defaultOpen = true,
  defaultComposerOpen = false,
  defaultAudience = 'executive',
  canManage = false,
  projectStatus,
  projectVisibility,
  otherMemberCount,
  notesEnabled,
  data,
}: {
  locale?: 'vi' | 'en';
  defaultOpen?: boolean;
  defaultComposerOpen?: boolean;
  defaultAudience?: 'executive' | 'client';
  canManage?: boolean;
  projectStatus?: string;
  projectVisibility?: ProjectVisibility;
  otherMemberCount?: number;
  notesEnabled?: boolean;
  data?: ProjectWeeklyStatusData;
}): string {
  const qc = queryHolder.current;
  qc.clear();
  if (data) {
    qc.setQueryData(projectWeeklyStatusQueryKey('acme', PROJECT_ID, locale, defaultAudience), data);
  }
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={qc}>
        <IntlProvider locale={locale} messages={catalog(locale) as never}>
          <ProjectWeeklyStatus
            slug="acme"
            projectId={PROJECT_ID}
            defaultOpen={defaultOpen}
            defaultComposerOpen={defaultComposerOpen}
            defaultAudience={defaultAudience}
            canManage={canManage}
            projectStatus={projectStatus}
            projectVisibility={projectVisibility}
            otherMemberCount={otherMemberCount}
            notesEnabled={notesEnabled}
          />
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  queryHolder.current.clear();
});

describe('ProjectWeeklyStatus component (#2597)', () => {
  it('stays collapsed behind the on-demand trigger button until clicked', () => {
    const htmlVi = renderCard({ locale: 'vi', defaultOpen: false });
    expect(htmlVi).toContain('Tình hình tuần này');
    expect(htmlVi).not.toContain('project-weekly-status-card');

    const htmlEn = renderCard({ locale: 'en', defaultOpen: false });
    expect(htmlEn).toContain('This week');
    expect(htmlEn).not.toContain('project-weekly-status-card');
  });

  it('renders deterministic counts, visible task titles, AI badge and Vy sentences when available', () => {
    const html = renderCard({ locale: 'vi', defaultOpen: true, data: fixture({ hiddenByEntityCount: 3 }) });
    expect(html).toContain('data-testid="project-weekly-status-card"');
    expect(html).toContain('data-testid="project-weekly-status-ai-badge"');
    expect(html).toContain('Vy (AI)');
    expect(html).toContain('Tuần này dự án hoàn thành 2 việc gồm Chốt bảng giá.');
    expect(html).toContain('Chốt bảng giá');
    expect(html).toContain('Đã ký duyệt.');
    expect(html).toContain('Kiểm tra hợp đồng');
    expect(html).toContain('Chờ khách duyệt mẫu');
    expect(html).toContain('Họp tổng kết');
    expect(html).toContain('2 bình luận');
    expect(html).toContain('Có 3 việc thuộc đơn vị bạn chưa có quyền xem');
  });

  it('marks the invisible characters of a task title an AI coworker wrote, and leaves a person\'s title as typed (#4421)', () => {
    const data = fixture();
    data.tasks.waiting = [{ id: '22222222-2222-4222-8222-222222222203', title: 'Chờ khách\u202e duyệt\u200b mẫu', tainted: true, status: 'waiting', due: null, commentCount: 0, latestComment: null }];
    data.tasks.dueNextWeek = [{ id: '22222222-2222-4222-8222-222222222204', title: 'Họp\u202e tổng kết', tainted: false, status: 'todo', due: null, commentCount: 0, latestComment: null }];
    const html = renderCard({ locale: 'vi', defaultOpen: true, data });
    expect(html).toContain('Chờ khách\u27e8U+202E\u27e9 duyệt\u27e8U+200B\u27e9 mẫu');
    expect(html).not.toContain('\u202e duyệt');
    // A title a person typed is shown as it is.
    expect(html).toContain('Họp\u202e tổng kết');
  });

  it('keeps counts and task lists visible and explains why Vy is unavailable on off, paused, budget, refused and forbidden states', () => {
    for (const [state, expectedPhrase] of [
      ['off', 'AI đang tắt trên máy chủ này'],
      ['paused', 'Vy đang tạm dừng theo công tắc ngắt AI'],
      ['budget', 'Vy đã dùng hết ngân sách AI tháng này'],
      ['refused', 'không đạt kiểm tra đối chiếu số liệu'],
      ['forbidden', 'Tài khoản chỉ xem không gọi được tóm tắt AI'],
      ['empty', 'Dự án chưa có công việc nào để tổng hợp tuần này'],
    ] as const) {
      const html = renderCard({
        locale: 'vi',
        defaultOpen: true,
        data: fixture({ ai: state, sentences: [] }),
      });
      expect(html, state).toContain('data-testid="weekly-count-done"');
      expect(html, state).toContain('data-testid="weekly-count-overdue"');
      expect(html, state).toContain('data-testid="project-weekly-status-unavailable"');
      expect(html, state).toContain(expectedPhrase);
      expect(html, state).not.toContain('data-testid="project-weekly-status-ai-badge"');
      expect(html, state).toContain('Kiểm tra hợp đồng');
    }
  });

  it('invalidates cached weekly status queries when refreshProjectQueries runs after board mutations', () => {
    const qc = queryHolder.current;
    const key = projectWeeklyStatusQueryKey('acme', PROJECT_ID, 'vi');
    qc.setQueryData(key, fixture());
    expect(qc.getQueryState(key)?.isInvalidated).toBe(false);

    refreshProjectQueries();
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('hides share/send controls for non-managers and archived projects, and renders manager composer with AI vs deterministic state (#2609)', () => {
    const aiData = fixture({ ai: 'used', sentences: ['Tuần này chốt bảng giá đúng hạn.'] });

    const nonManagerHtml = renderCard({ locale: 'vi', data: aiData });
    expect(nonManagerHtml).not.toContain('data-testid="project-weekly-status-share-section"');

    const archivedHtml = renderCard({
      locale: 'vi',
      data: aiData,
      projectStatus: 'archived',
      canManage: true,
      defaultComposerOpen: true,
      notesEnabled: true,
    });
    expect(archivedHtml).not.toContain('data-testid="project-weekly-status-share-section"');

    const aiManagerHtml = renderCard({
      locale: 'vi',
      data: aiData,
      canManage: true,
      otherMemberCount: 2,
      notesEnabled: true,
      defaultComposerOpen: true,
    });
    expect(aiManagerHtml).toContain('data-testid="project-weekly-status-composer"');
    expect(aiManagerHtml).toContain('data-ai-unedited="true"');
    expect(aiManagerHtml).toContain('border-proposal/60');
    expect(aiManagerHtml).toContain('data-testid="project-weekly-status-composer-ai-badge"');
    expect(aiManagerHtml).toContain('Chia sẻ vào ghi chú dự án');
    expect(aiManagerHtml).toContain('Gửi email cho thành viên dự án');

    const aiOffData = fixture({ ai: 'off', sentences: [] });
    const aiOffHtml = renderCard({
      locale: 'vi',
      data: aiOffData,
      canManage: true,
      otherMemberCount: 2,
      notesEnabled: true,
      defaultComposerOpen: true,
    });
    expect(aiOffHtml).toContain('data-ai-unedited="false"');
    expect(aiOffHtml).not.toContain('border-proposal/60');
    expect(aiOffHtml).not.toContain('data-testid="project-weekly-status-composer-ai-badge"');
    expect(aiOffHtml).toContain('hoàn thành 2 việc, quá hạn 1 việc, đang chờ 1 việc');

    const soloHtml = renderCard({
      locale: 'vi',
      data: aiData,
      canManage: true,
      otherMemberCount: 0,
      notesEnabled: false,
      defaultComposerOpen: true,
    });
    expect(soloHtml).toContain('data-testid="project-weekly-status-no-other-members"');
    expect(soloHtml).toContain('data-testid="project-weekly-status-notes-off"');

    const seeded = buildWeeklyStatusDraftSeed(aiData, (d) => d, {
      defaultTitle: (v) => `${v.project} (${v.from} - ${v.to})`,
      deterministicBody: (v) => `${v.done}/${v.overdue}/${v.waiting}/${v.nextDue}`,
    });
    expect(seeded.aiUnedited).toBe(true);
    expect(seeded.body).toBe('Tuần này chốt bảng giá đúng hạn.');
    const edited = updateWeeklyStatusDraftBody(seeded, 'Báo cáo đã được quản lý chỉnh sửa.');
    expect(edited.aiUnedited).toBe(false);
    expect(edited.body).toBe('Báo cáo đã được quản lý chỉnh sửa.');

    const longNameData = fixture({ project: { id: PROJECT_ID, name: 'A'.repeat(200), status: 'active' } });
    const longSeeded = buildWeeklyStatusDraftSeed(longNameData, (d) => d, {
      defaultTitle: (v) => `Báo cáo tuần: ${v.project} (${v.from} - ${v.to})`,
      deterministicBody: (v) => v.done,
    });
    expect(Array.from(longSeeded.title).length).toBeLessThanOrEqual(200);

    const privateHtml = renderCard({
      locale: 'vi',
      data: aiData,
      canManage: true,
      projectVisibility: 'private',
      otherMemberCount: 1,
      notesEnabled: true,
      defaultComposerOpen: true,
    });
    expect(privateHtml).toContain('data-testid="project-weekly-status-private-note-hint"');
    expect(weeklyStatusShareSuccessKey('private')).toBe('composer.sharedPrivateSuccess');
    expect(weeklyStatusShareSuccessKey('org')).toBe('composer.sharedSuccess');
    expect(weeklyStatusShareSuccessKey(undefined)).toBe('composer.sharedSuccess');
  });

  it('renders audience switcher, unified summary strip, OKRs, budget/margin redaction, deterministic AI-off summary, and Portal draft button (#9542)', () => {
    const execData = fixture({
      ai: 'off',
      audience: 'executive',
      sentences: [],
      deterministicSummary: 'Tuần này dự án Ra mắt Q4 hoàn thành 2 việc. Chi phí thực tế 8.500.000 VND, biên lợi nhuận gộp 1.500.000 VND (15%).',
      goals: [
        { id: '33333333-3333-4333-8333-333333333301', title: 'Tăng chuyển đổi Q4', quarter: '2026-Q4', status: 'active', computedProgressPct: '70.0' },
      ],
      budgetHealth: {
        hasBudget: true,
        billingMode: 'fixed_fee',
        currency: 'VND',
        budgetAmount: '10000000.00',
        spentAmount: '4500000.00',
        remainingAmount: '5500000.00',
        burnPct: '45.0',
        budgetHours: '40.00',
        hoursUsed: '18.00',
        remainingHours: '22.00',
        hoursBurnPct: '45.0',
        status: 'healthy',
        laborCostAmount: '2000000.0000',
        expenseTotalAmount: '6500000.0000',
        totalActualCostAmount: '8500000.0000',
        grossMarginAmount: '1500000.0000',
        grossMarginPct: '15.0',
        costBurnPct: '85.0',
        costAlertTier: 'warning_80',
        marginStatus: 'thin',
        weeklyBurnRateAmount: '2125000.0000',
        estimatedRunwayWeeks: '0.7',
        expenseCount: 1,
        hasCostData: true,
      },
    });

    // Manager in executive mode sees audience switcher, summary strip, OKRs, executive cost/margin, deterministic summary, and Save Portal Draft button.
    const execHtml = renderCard({
      locale: 'vi',
      canManage: true,
      defaultAudience: 'executive',
      defaultComposerOpen: true,
      otherMemberCount: 1,
      notesEnabled: true,
      data: execData,
    });
    expect(execHtml).toContain('data-testid="project-weekly-status-audience-switcher"');
    expect(execHtml).toContain('Nội bộ / Ban giám đốc');
    expect(execHtml).toContain('Khách hàng (ẩn giá vốn &amp; lợi nhuận)');
    expect(execHtml).toContain('data-testid="project-weekly-status-summary-strip"');
    expect(execHtml).toContain('data-testid="weekly-strip-delivery"');
    expect(execHtml).toContain('data-testid="weekly-strip-okrs"');
    expect(execHtml).toContain('data-testid="weekly-strip-budget"');
    expect(execHtml).toContain('data-testid="weekly-strip-margin"');
    expect(execHtml).toContain('data-testid="project-weekly-status-executive-financials"');
    expect(execHtml).toContain('8.500.000 VND');
    expect(execHtml).toContain('1.500.000 VND');
    expect(execHtml).toContain('Tăng chuyển đổi Q4');
    expect(execHtml).toContain('data-testid="project-weekly-status-deterministic-summary"');
    expect(execHtml).toContain('data-testid="project-weekly-status-save-portal-draft"');
    expect(execHtml).toContain('Lưu nháp Portal khách hàng');

    // Non-manager in executive mode NEVER sees executive financials.
    const memberHtml = renderCard({
      locale: 'vi',
      canManage: false,
      defaultAudience: 'executive',
      data: {
        ...execData,
        budgetHealth: {
          hasBudget: true,
          billingMode: 'fixed_fee',
          currency: 'VND',
          budgetAmount: '10000000.00',
          spentAmount: '4500000.00',
          remainingAmount: '5500000.00',
          burnPct: '45.0',
          budgetHours: '40.00',
          hoursUsed: '18.00',
          remainingHours: '22.00',
          hoursBurnPct: '45.0',
          status: 'healthy',
        },
      },
    });
    expect(memberHtml).not.toContain('data-testid="project-weekly-status-executive-financials"');
    expect(memberHtml).not.toContain('data-testid="weekly-strip-margin"');
    expect(memberHtml).toContain('data-testid="project-weekly-status-exec-restricted-note"');

    // Client mode strictly hides internal costs/margin and renders client redaction badge.
    const clientData = fixture({
      ai: 'off',
      audience: 'client',
      sentences: [],
      deterministicSummary: 'Tuần này dự án Ra mắt Q4 hoàn thành 2 việc. Tiến độ ngân sách: đã sử dụng 45% ngân sách, 18/40 giờ.',
      budgetHealth: {
        hasBudget: true,
        billingMode: 'fixed_fee',
        currency: 'VND',
        budgetAmount: '10000000.00',
        spentAmount: '4500000.00',
        remainingAmount: '5500000.00',
        burnPct: '45.0',
        budgetHours: '40.00',
        hoursUsed: '18.00',
        remainingHours: '22.00',
        hoursBurnPct: '45.0',
        status: 'healthy',
      },
    });
    const clientHtml = renderCard({
      locale: 'vi',
      canManage: true,
      defaultAudience: 'client',
      defaultComposerOpen: true,
      data: clientData,
    });
    expect(clientHtml).toContain('data-testid="project-weekly-status-client-redaction-badge"');
    expect(clientHtml).not.toContain('data-testid="project-weekly-status-executive-financials"');
    expect(clientHtml).not.toContain('data-testid="weekly-strip-margin"');
    expect(clientHtml).not.toContain('8.500.000');
    expect(clientHtml).not.toContain('1.500.000');
    expect(clientHtml).toContain('45%');

    // Draft seed uses server deterministicSummary when AI is off, and preserves aiOrigin across body edits.
    const seededDet = buildWeeklyStatusDraftSeed(clientData, (d) => d, {
      defaultTitle: (v) => `${v.project} (${v.from} - ${v.to})`,
      deterministicBody: () => 'fallback-template',
    });
    expect(seededDet.aiUnedited).toBe(false);
    expect(seededDet.aiOrigin).toBe(false);
    expect(seededDet.body).toContain('đã sử dụng 45% ngân sách');

    const aiSeed = buildWeeklyStatusDraftSeed(fixture({ ai: 'used', sentences: ['Bản nháp Vy.'] }), (d) => d, {
      defaultTitle: (v) => v.project,
      deterministicBody: () => 'fallback',
    });
    const aiEdited = updateWeeklyStatusDraftBody(aiSeed, 'Bản nháp Vy đã chỉnh nhẹ.');
    expect(aiEdited.aiUnedited).toBe(false);
    expect(aiEdited.aiOrigin).toBe(true);

    // Executive composer shows cost-redaction share warning; unpriced budgeted project (hasCostData: false) hides executive financials.
    expect(execHtml).toContain('data-testid="project-weekly-status-exec-share-warning"');
    const unpricedHtml = renderCard({
      locale: 'vi',
      canManage: true,
      defaultAudience: 'executive',
      data: fixture({
        ai: 'off',
        audience: 'executive',
        sentences: [],
        budgetHealth: {
          ...execData.budgetHealth!,
          laborCostAmount: '0.0000',
          expenseTotalAmount: '0.0000',
          totalActualCostAmount: '0.0000',
          grossMarginAmount: '10000000.0000',
          grossMarginPct: '100.0',
          marginStatus: 'none',
          hasCostData: false,
        },
      }),
    });
    expect(unpricedHtml).not.toContain('data-testid="project-weekly-status-executive-financials"');
    expect(unpricedHtml).not.toContain('data-testid="weekly-strip-margin"');
  });
});
