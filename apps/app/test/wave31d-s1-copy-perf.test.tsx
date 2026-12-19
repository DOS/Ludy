// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 31D Slice 1 (#10089): Vietnamese copy polish, Teamwork route lazy-splitting,
// and TaskDetailWorkspace / TaskChecklistSection keystroke re-render isolation.
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const TASK_ID = '20000000-0000-4000-8000-000000003101';
const PROJECT_ID = '10000000-0000-4000-8000-000000003101';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const renderCounters = vi.hoisted(() => ({
  taskTitleTextCalls: 0,
  checklistCountCalls: 0,
}));

vi.mock('../src/lib/task-title.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/task-title.ts')>();
  return {
    ...actual,
    taskTitleText: (...args: Parameters<typeof actual.taskTitleText>) => {
      renderCounters.taskTitleTextCalls += 1;
      return actual.taskTitleText(...args);
    },
  };
});

vi.mock('@ludy/kernel-contract', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ludy/kernel-contract')>();
  return {
    ...actual,
    countTaskChecklistSteps: (...args: Parameters<typeof actual.countTaskChecklistSteps>) => {
      renderCounters.checklistCountCalls += 1;
      return actual.countTaskChecklistSteps(...args);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const key = [...path, args?.input ?? {}];
            return {
              queryKey: key,
              queryFn: () => {
                const cached = queryClientState.current.getQueryData(key);
                return Promise.resolve(cached ?? null);
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async () => ({ ok: true }),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: queryClientState.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'projects', 'notes'] }) }));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useParams: () => ({ slug: 'demo-org', id: TASK_ID }),
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
    Link: ({ children, to, className }: { children?: ReactNode; to: string; className?: string }) =>
      createElement('a', { href: to, className }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { TaskDetailPage } = await import('../src/routes/tasks.tsx');
const { TaskChecklistSection } = await import('../src/components/task-checklist.tsx');

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={queryClientState.current}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

describe('Wave 31D Slice 1: Vietnamese copy polish (#10089)', () => {
  it('uses natural Vietnamese phrasing across comms, portal, automations, notes comments, and transcript speakers', () => {
    expect(viMessages.notes.transcript.speakersLabel).toBe('Người phát biểu nhận diện được');
    expect(viMessages.projects.comms.channelDescPlaceholder).toBe('Mô tả ngắn về mục đích thảo luận của kênh...');
    expect(viMessages.projects.comms.emptyThreadsHint).toBe(
      'Bắt đầu thảo luận theo chủ đề để cả nhóm nắm bối cảnh rõ ràng và không trôi thông tin.',
    );
    expect(viMessages.projects.comms.emptyUnreadThreadsHint).toBe(
      'Bạn đã đọc hết các thảo luận chưa xem trong kênh này.',
    );
    expect(viMessages.projects.comms.selectThreadHint).toBe(
      'Chọn một chủ đề ở cột giữa để xem toàn bộ thảo luận và phản hồi.',
    );
    expect(viMessages.projects.comms.inboxEmptyHint.all).toBe(
      'Khi bạn được nhắc tên hoặc tham gia thảo luận trong các dự án, tin nhắn sẽ xuất hiện tại đây.',
    );
    expect(viMessages.projects.portal.admin.emptyBody).toBe(
      'Chia sẻ tiến độ dự án với khách hàng chỉ bằng 1 đường link, khách xem được tình trạng và gửi phản hồi ngay mà không cần tài khoản.',
    );
    expect(viMessages.projects.automations.actions.vy_summarize_thread).toBe(
      'Đề xuất @Vy tóm tắt chủ đề thảo luận',
    );
    expect(viMessages.projects.automations.proposals.actionType.summarize_thread).toBe(
      '@Vy tóm tắt thảo luận',
    );
    expect(viMessages.commands['notes.comment.create']).toBe('Thêm bình luận vào ghi chú');
    expect(viMessages.commands['notes.comment.delete']).toBe('Xóa bình luận trên ghi chú');
    expect(viMessages.commands['projects.automation.vy_suggest_source']).toBe(
      'Đề xuất tự động hóa với @Vy từ ghi chú hoặc cuộc họp',
    );

    const updatedStrings = [
      viMessages.notes.transcript.speakersLabel,
      viMessages.projects.comms.channelDescPlaceholder,
      viMessages.projects.comms.emptyThreadsHint,
      viMessages.projects.comms.emptyUnreadThreadsHint,
      viMessages.projects.comms.selectThreadHint,
      viMessages.projects.comms.inboxEmptyHint.all,
      viMessages.projects.portal.admin.emptyBody,
      viMessages.projects.automations.actions.vy_summarize_thread,
      viMessages.projects.automations.proposals.actionType.summarize_thread,
      viMessages.commands['notes.comment.create'],
      viMessages.commands['notes.comment.delete'],
      viMessages.commands['projects.automation.vy_suggest_source'],
    ];
    for (const copy of updatedStrings) {
      expect(copy).not.toMatch(/trao đổi/i);
      expect(copy).not.toContain('\u2014');
    }
  });

  it('fixes Ludy Projects brand diacritic typos ("Công tác" -> "Cộng tác") while keeping business-trip copy intact', () => {
    const viSrc = readFileSync(new URL('../src/i18n/messages/vi.ts', import.meta.url), 'utf8');

    // No remaining Ludy Projects module brand typos with "Công tác" (missing dot below).
    expect(viSrc).not.toMatch(/Ludy Công tác/i);
    expect(viSrc).not.toMatch(/dự án Công tác/i);
    expect(viSrc).not.toMatch(/công việc Công tác/i);
    expect(viSrc).not.toMatch(/Đồng bộ Công tác/i);
    expect(viSrc).not.toMatch(/Công tác đang tắt/i);
    expect(viSrc).not.toMatch(/Công tác đã tắt/i);
    expect(viSrc).not.toMatch(/ứng dụng Công tác/i);
    expect(viSrc).not.toMatch(/mô-đun Công tác/i);
    expect(viSrc).not.toMatch(/mục tiêu Công tác/i);
    expect(viSrc).not.toMatch(/gắn với Công tác/i);
    expect(viSrc).not.toMatch(/kết quả then chốt Công tác/i);

    // Spot-check fixed keys use "Cộng tác".
    expect(viMessages.hrOkr.projectsBridge.enabled).toBe('Ludy Cộng tác đang bật');
    expect(viMessages.hrOkr.projectsBridge.disabled).toBe('Ludy Cộng tác đang tắt');
    expect(viMessages.hrOkr.projectsBridge.disabledBanner).toContain('Ludy Cộng tác đang tắt');
    expect(viMessages.hr.probation.projectsDisabledHint).toContain('Ludy Cộng tác đang tắt');

    // Legitimate business-trip and employment-history strings stay untouched.
    expect(viSrc).toContain('Công tác phí');
    expect(viSrc).toContain('Đơn xin đi công tác');
    expect(viSrc).toContain('Quá trình công tác');
    expect(viSrc).toContain('giấy xác nhận công tác');

    // EN/VI key parity on touched sections remains intact.
    expect(Object.keys(viMessages.projects.comms).sort()).toEqual(Object.keys(enMessages.projects.comms).sort());
    expect(Object.keys(viMessages.hrOkr.projectsBridge).sort()).toEqual(
      Object.keys(enMessages.hrOkr.projectsBridge).sort(),
    );
  });
});

describe('Wave 31D Slice 1: Teamwork route lazy-splitting (#10089)', () => {
  it('lazy-loads heavy non-default tabs and dialogs in projects.tsx and project-budget-card.tsx', () => {
    const projectsSrc = readFileSync(new URL('../src/routes/projects.tsx', import.meta.url), 'utf8');
    const budgetCardSrc = readFileSync(
      new URL('../src/components/projects/project-budget-card.tsx', import.meta.url),
      'utf8',
    );

    const forbiddenStaticProjectsImports = [
      'project-comms-workspace.tsx',
      'project-comms-inbox-panel.tsx',
      'project-spreadsheet-view.tsx',
      'project-calendar-view.tsx',
      'project-timeline-view.tsx',
      'project-portfolio-view.tsx',
      'project-portfolio-gantt.tsx',
      'project-workload-panel.tsx',
      'project-portal-panel.tsx',
      'project-roadmap-panel.tsx',
      'project-delivery-analytics-panel.tsx',
      'project-automation-studio.tsx',
      'project-automations-dialog.tsx',
      'project-meta-fields-dialog.tsx',
      'project-triage-panel.tsx',
      'project-time-panel.tsx',
      'project-github-settings-dialog.tsx',
      'project-issue-templates-dialog.tsx',
      'project-labels-dialog.tsx',
      'project-nav-customize-dialog.tsx',
      'project-columns-dialog.tsx',
      'project-shortcuts-dialog.tsx',
      'project-tasks-from-source-dialog.tsx',
      'project-template-dialog.tsx',
    ];
    for (const mod of forbiddenStaticProjectsImports) {
      const staticImportRe = new RegExp(`^\\s*import\\s+(?!type\\b).*from\\s+['"][^'"]*${mod.replace('.', '\\.')}['"]`, 'm');
      expect(projectsSrc, `static import of ${mod} in projects.tsx`).not.toMatch(staticImportRe);
    }

    expect(projectsSrc).toContain('lazy(() =>');
    expect(projectsSrc).toContain('<Suspense');

    expect(budgetCardSrc).not.toMatch(/^\s*import\s+(?!type\b).*from\s+['"]\.\/project-retainer-panel\.tsx['"]/m);
    expect(budgetCardSrc).not.toMatch(
      /^\s*import\s+(?!type\b).*from\s+['"]\.\/project-budget-health-brief-dialog\.tsx['"]/m,
    );
    expect(budgetCardSrc).toContain("import('./project-retainer-panel.tsx')");
    expect(budgetCardSrc).toContain("import('./project-budget-health-brief-dialog.tsx')");
    expect(budgetCardSrc).toContain('<Suspense');
  });

  it('lazy-loads heavy non-default panels and dialogs in notes.tsx, notes-meetings-hub.tsx, and my-work.tsx', () => {
    const notesSrc = readFileSync(new URL('../src/routes/notes.tsx', import.meta.url), 'utf8');
    const hubSrc = readFileSync(new URL('../src/components/notes-meetings-hub.tsx', import.meta.url), 'utf8');
    const myWorkSrc = readFileSync(new URL('../src/routes/my-work.tsx', import.meta.url), 'utf8');

    const forbiddenStaticNotesImports = [
      'note-import-dialog.tsx',
      'note-print-dialog.tsx',
      'note-share-comms-dialog.tsx',
      'note-share-dialog.tsx',
      'note-embed-picker-dialog.tsx',
      'note-project-kickoff-dialog.tsx',
      'note-knowledge-qa-panel.tsx',
      'notes-governance-panel.tsx',
      'note-wiki-audit-dialog.tsx',
      'note-sop-vy-dialog.tsx',
      'notes-meetings-hub.tsx',
      'notes-vy-organizer.tsx',
    ];
    for (const mod of forbiddenStaticNotesImports) {
      const staticImportRe = new RegExp(`^\\s*import\\s+(?!type\\b).*from\\s+['"][^'"]*${mod.replace('.', '\\.')}['"]`, 'm');
      expect(notesSrc, `static import of ${mod} in notes.tsx`).not.toMatch(staticImportRe);
    }
    expect(notesSrc).toContain('lazy(() =>');
    expect(notesSrc).toContain('<Suspense');

    expect(hubSrc).not.toMatch(/^\s*import\s+(?!type\b).*from\s+['"]\.\/note-transcript-dialog\.tsx['"]/m);
    expect(hubSrc).toContain("import('./note-transcript-dialog.tsx')");
    expect(hubSrc).toContain('<Suspense');

    const forbiddenStaticMyWorkImports = [
      'my-work-calendar-sync-bar.tsx',
      'my-work-split-calendar-rail.tsx',
      'my-work-vy-planner.tsx',
      'my-work-focus-bar.tsx',
      'my-work-smart-filter-dialog.tsx',
      'my-work-shortcuts-dialog.tsx',
      'my-work-shutdown-modal.tsx',
      'my-work-timebox-calendar.tsx',
      'note-import-dialog.tsx',
      'todo-detail-modal.tsx',
      'todo-feed-dialog.tsx',
    ];
    for (const mod of forbiddenStaticMyWorkImports) {
      const staticImportRe = new RegExp(`^\\s*import\\s+(?!type\\b).*from\\s+['"][^'"]*${mod.replace('.', '\\.')}['"]`, 'm');
      expect(myWorkSrc, `static import of ${mod} in my-work.tsx`).not.toMatch(staticImportRe);
    }
    expect(myWorkSrc).toContain('lazy(() =>');
    expect(myWorkSrc).toContain('<Suspense');
  });
});

describe('Wave 31D Slice 1: Comment & checklist keystroke re-render isolation (#10089)', () => {
  const domHarness = createScopedDomHarness();
  const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

  beforeEach(() => {
    queryClientState.current.clear();
    renderCounters.taskTitleTextCalls = 0;
    renderCounters.checklistCountCalls = 0;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function typeValue(node: FakeDomNode, next: string) {
    await act(async () => {
      if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
      valueSetter.call(node, next);
      node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
  }

  it('does not re-render TaskDetailWorkspace when typing in the comment composer', async () => {
    const qc = queryClientState.current;
    qc.setQueryData(['org', 'get', {}], {
      role: 'owner',
      members: [{ userId: 'u-1', displayName: 'Anh Le', email: 'anh@example.com', role: 'owner' }],
    });
    qc.setQueryData(['chart', 'get', {}], { root: [], positions: [], agents: [], killSwitches: [] });
    qc.setQueryData(['tasks', 'get', { id: TASK_ID }], {
      task: {
        id: TASK_ID,
        title: 'Hoàn thiện báo cáo tháng',
        description: null,
        status: 'in_progress',
        assigneePositionId: null,
        due: null,
        checklist: [],
        tainted: false,
        checkedOut: false,
        revision: 1,
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
      comments: [],
      permissions: {
        canEdit: true,
        canComment: true,
        canAssign: true,
        canChangeStatus: true,
        canCancel: true,
      },
    });
    qc.setQueryData(['projects', 'taskProjects', { taskId: TASK_ID }], [
      { id: PROJECT_ID, name: 'Kế toán Q4', key: 'KT', issueKey: 'KT-1', canWrite: true, canManage: true },
    ]);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrap(<TaskDetailPage />));
    });

    const input = container.querySelector('[data-testid="task-detail-comment-input"]');
    expect(input).not.toBeNull();

    const baselineRenders = renderCounters.taskTitleTextCalls;
    expect(baselineRenders).toBeGreaterThan(0);

    await typeValue(input!, 'X');
    await typeValue(input!, 'Xi');
    await typeValue(input!, 'Xin');
    await typeValue(input!, 'Xin ch');
    await typeValue(input!, 'Xin chào cả nhóm');

    expect(input!.value).toBe('Xin chào cả nhóm');
    expect(renderCounters.taskTitleTextCalls).toBe(baselineRenders);
  });

  it('does not re-render TaskChecklistSection or existing checklist rows while typing a new step', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const steps = [
      { text: 'Bước 1', done: true },
      { text: 'Bước 2', done: false },
    ];

    await act(async () => {
      root.render(wrap(<TaskChecklistSection taskId={TASK_ID} checklist={steps} revision={1} />));
    });

    const addInput = container.querySelector(`input[aria-label="${viMessages.tasks.checklistNewStep}"]`);
    expect(addInput).not.toBeNull();

    const baselineCounts = renderCounters.checklistCountCalls;
    expect(baselineCounts).toBeGreaterThan(0);

    await typeValue(addInput!, 'B');
    await typeValue(addInput!, 'Bư');
    await typeValue(addInput!, 'Bước 3 mới');

    expect(addInput!.value).toBe('Bước 3 mới');
    expect(renderCounters.checklistCountCalls).toBe(baselineCounts);
  });
});
