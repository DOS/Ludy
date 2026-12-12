// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17C Slice 3 (#8351, Epic #8339): End-of-Day Shutdown Ritual modal unit tests.
// Covers deterministic wrap-up, AI-off & budget fallbacks, batch rollover selection & sequential execution
// with optimistic locking, Comms handoff link, and strict EN/VI i18n copy parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type DailyReviewResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-mock-dialog="">{children}</div> : null),
  DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div role="dialog" data-close-label={closeLabel} {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children, className }: { children?: ReactNode; className?: string }) => <h2 className={className}>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children, className }: { children?: ReactNode; className?: string }) => <div className={className}>{children}</div>,
  DialogClose: ({ render, children }: { render?: ReactNode; children?: ReactNode }) => <>{render ?? children}</>,
}));

vi.mock('../src/lib/api.ts', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const {
  MyWorkShutdownModal,
  buildShutdownRolloverState,
  runSequentialBatchRollover,
  selectRolloverTodoItems,
} = await import('../src/components/my-work/my-work-shutdown-modal.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_REVIEW: DailyReviewResult = {
  ai: 'off',
  tainted: false,
  runId: null,
  today: '2026-12-12',
  tomorrow: '2026-12-13',
  counts: {
    completedToday: 2,
    completedTodosToday: 1,
    completedTasksToday: 1,
    unfinishedToday: 1,
    overdue: 1,
  },
  summary: 'Hôm nay bạn đã hoàn thành 2 việc. Còn 2 việc chưa xong để dời lịch gọn gàng.',
  completedToday: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'todo',
      title: 'Gửi bảng báo giá Q4',
      priority: 1,
      tags: ['sales'],
      projectName: null,
      completedAt: '2026-12-12T08:00:00.000Z',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      kind: 'task',
      title: 'Duyệt thiết kế trang chủ',
      priority: null,
      tags: [],
      projectName: 'Website mới',
      completedAt: '2026-12-12T10:30:00.000Z',
    },
  ],
  unfinished: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      kind: 'todo',
      title: 'Đối soát công nợ khách B',
      priority: 1,
      dueOn: '2026-12-11',
      overdue: true,
      tags: [],
      revision: 4,
      projectName: null,
      suggestedDueOn: '2026-12-13',
      reason: 'Việc đã quá hạn: dời sang ngày mai để xử lý dứt điểm.',
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      kind: 'todo',
      title: 'Chuẩn bị slide họp đầu tuần',
      priority: 3,
      dueOn: '2026-12-12',
      overdue: false,
      tags: [],
      revision: 2,
      projectName: null,
      suggestedDueOn: '2026-12-14',
      reason: 'Chưa hoàn thành hôm nay: chuyển sang ngày làm việc tiếp theo.',
    },
    {
      id: '55555555-5555-4555-8555-555555555555',
      kind: 'task',
      title: 'Kiểm thử luồng thanh toán',
      priority: null,
      dueOn: '2026-12-12',
      overdue: false,
      tags: [],
      revision: null,
      projectName: 'Cổng thanh toán',
      suggestedDueOn: '2026-12-13',
      reason: 'Việc nhóm chưa hoàn thành.',
    },
  ],
  tomorrowTop3: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      kind: 'todo',
      title: 'Đối soát công nợ khách B',
      priority: 1,
      dueOn: '2026-12-11',
      reason: 'Đã quá hạn, cần xử lý sớm vào ngày mai.',
    },
  ],
  standupDraft: 'Hôm nay: Đã hoàn thành 2 việc (Gửi bảng báo giá Q4, Duyệt thiết kế trang chủ).\nNgày mai: Ưu tiên Đối soát công nợ khách B.',
};

describe('MyWorkShutdownModal helpers & UI (#8351)', () => {
  it('builds rollover drafts only for personal to-dos and skips team tasks', () => {
    const drafts = buildShutdownRolloverState(SAMPLE_REVIEW);
    expect(Object.keys(drafts)).toEqual([
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
    ]);
    expect(drafts['33333333-3333-4333-8333-333333333333']?.targetDate).toBe('2026-12-13');
    expect(drafts['44444444-4444-4444-8444-444444444444']?.targetDate).toBe('2026-12-14');

    // Unselecting one item excludes it from batch submission
    drafts['44444444-4444-4444-8444-444444444444']!.selected = false;
    const selected = selectRolloverTodoItems(SAMPLE_REVIEW, drafts);
    expect(selected).toEqual([
      {
        todoId: '33333333-3333-4333-8333-333333333333',
        revision: 4,
        dueOn: '2026-12-13',
      },
    ]);
  });

  it('executes batch rollover sequentially and reports partial optimistic-lock failures without aborting others', async () => {
    const order: string[] = [];
    const outcome = await runSequentialBatchRollover(
      [
        { todoId: 'todo-1', revision: 4, dueOn: '2026-12-13' },
        { todoId: 'todo-2', revision: 2, dueOn: '2026-12-14' },
      ],
      async (candidate) => {
        order.push(`${candidate.todoId}@r${candidate.revision}->${candidate.dueOn}`);
        if (candidate.todoId === 'todo-2') {
          throw new Error('TODO_REVISION_CONFLICT');
        }
      },
    );
    expect(order).toEqual(['todo-1@r4->2026-12-13', 'todo-2@r2->2026-12-14']);
    expect(outcome.succeededIds).toEqual(['todo-1']);
    expect(outcome.failures).toEqual([{ todoId: 'todo-2', message: 'TODO_REVISION_CONFLICT' }]);
  });

  it('renders deterministic AI-off mode, celebrate done, rollover rows, Top 3, and standup handoff in VI and EN', () => {
    const viHtml = renderWithIntl(
      'vi',
      <MyWorkShutdownModal
        slug="demo"
        open={true}
        onOpenChange={() => {}}
        viewerTz={DEFAULT_TIME_ZONE}
        initialReview={SAMPLE_REVIEW}
        projectsEnabledOverride={true}
      />,
    );
    expect(viHtml).toContain('data-testid="my-work-shutdown-modal"');
    expect(viHtml).toContain('data-close-label="Đóng"');
    expect(viHtml).toContain('Chế độ tự động · Không cần AI');
    expect(viHtml).toContain('2 việc đã xong');
    expect(viHtml).toContain('Gửi bảng báo giá Q4');
    expect(viHtml).toContain('Duyệt thiết kế trang chủ');
    expect(viHtml).toContain('Đối soát công nợ khách B');
    expect(viHtml).toContain('Dời lịch các việc đã chọn (2)');
    expect(viHtml).toContain('Ưu tiên Top 3 ngày mai');
    expect(viHtml).toContain('Sao chép báo cáo');
    expect(viHtml).toContain('/o/demo/projects?tab=inbox');
    expect(viHtml).toContain('Mở Thảo luận dự án');

    const enHtml = renderWithIntl(
      'en',
      <MyWorkShutdownModal
        slug="demo"
        open={true}
        onOpenChange={() => {}}
        viewerTz={DEFAULT_TIME_ZONE}
        initialReview={{ ...SAMPLE_REVIEW, ai: 'used', tainted: true, runId: '99999999-9999-4999-8999-999999999999' }}
        projectsEnabledOverride={false}
      />,
    );
    expect(enHtml).toContain('Polished by Vy · AI');
    expect(enHtml).toContain('Roll over selected (2)');
    expect(enHtml).toContain('Copy standup');
    expect(enHtml).not.toContain('shutdown-open-comms-link');

    const budgetHtml = renderWithIntl(
      'vi',
      <MyWorkShutdownModal
        slug="demo"
        open={true}
        onOpenChange={() => {}}
        viewerTz={DEFAULT_TIME_ZONE}
        initialReview={{ ...SAMPLE_REVIEW, ai: 'budget' }}
        projectsEnabledOverride={true}
      />,
    );
    expect(budgetHtml).toContain('data-testid="shutdown-ai-fallback-notice"');
    expect(budgetHtml).toContain('Ngân sách Vy tạm hết');
  });

  it('maintains strict EN/VI i18n parity and <= 140 char inline strings for myWork.shutdown', () => {
    const viKeys = Object.keys(viMessages.myWork.shutdown).sort();
    const enKeys = Object.keys(en.myWork.shutdown).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      const value = viMessages.myWork.shutdown[key as keyof typeof viMessages.myWork.shutdown];
      expect(value.length, `vi myWork.shutdown.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
    }
    expect(viMessages.commands.notes.vy.daily_review_inputs.length).toBeGreaterThan(10);
    expect(en.commands.notes.vy.daily_review_inputs.length).toBeGreaterThan(10);
  });
});
