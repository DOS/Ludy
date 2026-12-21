// SPDX-License-Identifier: AGPL-3.0-only
// Client helpers and SSR checks for Projects screens and board/list views (#2591, ADR-0048).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderLazyToStaticMarkup } from './render-lazy.ts';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectBoard, ProjectListResult, ProjectSeat, ProjectTaskCard } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  boardColumns,
  boardPlaceholderForProject,
  commitBoardStatusMove,
  createBoardBatchTracker,
  createBoardMutationQueue,
  defaultProjectView,
  filterProjects,
  groupBoardTasks,
  hasUnseatedTeamMembers,
  isTaskOverdue,
  optimisticMoveTask,
  optimisticReorderTask,
  projectCompletionPct,
  sortBoardTasks,
  statusFilterIncludesCancelled,
  type BoardOrderClient,
} from '../src/lib/projects.ts';

const authState = vi.hoisted(() => ({ modules: ['projects', 'notes'] as string[] }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: authState.modules }),
}));

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { clientForOrg: () => node([]), orpc: node([]), queryClient: queryClientState.current, errorMessage: String };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; 'data-testid'?: string; className?: string }) =>
      createElement('a', { href: to, 'data-testid': rest['data-testid'], className: rest.className }, children),
  };
});

const { ProjectBoardView } = await import('../src/components/project-board.tsx');
const {
  ProjectsPage,
  ProjectDetailPage,
  ProjectDetailView,
  boardOrderClientForOrg,
  buildProjectBoardInput,
  buildProjectTimelineInput,
  countOtherProjectMembers,
  resolveTimeTabTasks,
} = await import('../src/routes/projects.tsx');
const { buildProjectDetailsUpdateInput, ProjectVisibilityField } = await import('../src/components/project-task-dialog.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const card = (over: Partial<ProjectTaskCard>): ProjectTaskCard => ({
  id: '10000000-0000-4000-8000-000000000001',
  title: 'Kiểm tra chứng từ',
  description: null,
  status: 'todo',
  assigneePositionId: null,
  due: null,
  checklist: [],
  tainted: false,
  checkedOut: false,
  commentCount: 0,
  createdAt: '2026-11-10T01:00:00.000Z',
  addedAt: '2026-11-10T01:00:00.000Z',
  ...over,
});

const seat = (over: Partial<ProjectSeat>): ProjectSeat => ({
  id: '20000000-0000-4000-8000-000000000001',
  title: 'Kế toán trưởng',
  status: 'active',
  onProject: true,
  holder: { type: 'agent', agentId: '30000000-0000-4000-8000-000000000001', name: 'Kế toán AI' },
  ...over,
});

describe('projects helpers (#2591)', () => {
  it('defaults to list view on phone widths (<768px) and board view on wider screens', () => {
    expect(defaultProjectView(360)).toBe('list');
    expect(defaultProjectView(767)).toBe('list');
    expect(defaultProjectView(768)).toBe('board');
    expect(defaultProjectView(1280)).toBe('board');
  });

  it('keeps cancelled behind a filter in boardColumns', () => {
    expect(boardColumns(false)).toEqual(['todo', 'in_progress', 'waiting', 'in_review', 'done']);
    expect(boardColumns(true)).toEqual(['todo', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled']);
  });

  it('orders tasks by due ASC NULLS LAST, then createdAt ASC, then id ASC', () => {
    const tNullEarly = card({ id: 'b', due: null, createdAt: '2026-11-01T00:00:00.000Z' });
    const tNullLate = card({ id: 'a', due: null, createdAt: '2026-11-02T00:00:00.000Z' });
    const tDueLater = card({ id: 'c', due: '2026-11-20T00:00:00.000Z', createdAt: '2026-11-01T00:00:00.000Z' });
    const tDueEarlier = card({ id: 'd', due: '2026-11-12T00:00:00.000Z', createdAt: '2026-11-05T00:00:00.000Z' });

    const sorted = sortBoardTasks([tNullLate, tDueLater, tNullEarly, tDueEarlier]);
    expect(sorted.map((t) => t.id)).toEqual(['d', 'c', 'b', 'a']);
  });

  it('groups into status columns preserving manual order, omits cancelled unless asked, and moves/reorders optimistically', () => {
    const tFirst = card({ id: 't1', status: 'todo', due: '2026-11-25T00:00:00.000Z' });
    const tSecond = card({ id: 't2', status: 'todo', due: '2026-11-01T00:00:00.000Z' });
    const cancelled = card({ id: 't3', status: 'cancelled' });

    // Preserves input order (server sort_key or saved-view sort) instead of overriding with due date.
    expect(groupBoardTasks([tFirst, tSecond, cancelled], false).todo.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(groupBoardTasks([tFirst, tSecond, cancelled], false).cancelled).toEqual([]);
    expect(groupBoardTasks([tFirst, tSecond, cancelled], true).cancelled).toHaveLength(1);

    const moved = optimisticMoveTask([tFirst, cancelled], 't1', 'done');
    expect(moved.find((t) => t.id === 't1')?.status).toBe('done');

    expect(optimisticReorderTask([tFirst, tSecond], 't2', { place: 'before', anchorId: 't1' }).map((t) => t.id)).toEqual(['t2', 't1']);
    expect(optimisticReorderTask([tFirst, tSecond], 't1', { place: 'after', anchorId: 't2' }).map((t) => t.id)).toEqual(['t2', 't1']);

    const movedAndPlaced = optimisticMoveTask([tFirst, tSecond, cancelled], 't3', 'todo', { place: 'before', anchorId: 't2' });
    expect(movedAndPlaced.find((t) => t.id === 't3')?.status).toBe('todo');
    expect(movedAndPlaced.map((t) => t.id)).toEqual(['t1', 't3', 't2']);

    expect(statusFilterIncludesCancelled({ v: 1, all: [{ field: 'status', op: 'is', value: 'cancelled' }] })).toBe(true);
    expect(statusFilterIncludesCancelled({ v: 1, all: [{ field: 'status', op: 'in', value: ['todo', 'cancelled'] }] })).toBe(true);
    expect(statusFilterIncludesCancelled({ v: 1, all: [{ field: 'status', op: 'is', value: 'todo' }] })).toBe(false);
  });

  it('detects overdue only for non-done/non-cancelled tasks past due date, and computes completion %', () => {
    const now = Date.parse('2026-11-15T12:00:00.000Z');
    expect(isTaskOverdue({ due: '2026-11-15T11:00:00.000Z', status: 'todo' }, now)).toBe(true);
    expect(isTaskOverdue({ due: '2026-11-15T11:00:00.000Z', status: 'done' }, now)).toBe(false);
    expect(isTaskOverdue({ due: '2026-11-15T11:00:00.000Z', status: 'cancelled' }, now)).toBe(false);
    expect(isTaskOverdue({ due: '2026-11-16T00:00:00.000Z', status: 'todo' }, now)).toBe(false);
    expect(isTaskOverdue({ due: null, status: 'todo' }, now)).toBe(false);

    expect(projectCompletionPct(0, 0)).toBe(0);
    expect(projectCompletionPct(3, 1)).toBe(25);
    expect(projectCompletionPct(0, 5)).toBe(100);
  });

  it('detects unseated team members only for multi-member team orgs', () => {
    expect(hasUnseatedTeamMembers({ isTeamOrg: false, viewerHasSeat: false, members: [], seats: [] })).toBe(false);
    expect(hasUnseatedTeamMembers({ isTeamOrg: true, viewerHasSeat: false, members: [], seats: [] })).toBe(true);
    expect(
      hasUnseatedTeamMembers({
        isTeamOrg: true,
        viewerHasSeat: true,
        members: [
          { userId: 'u1', role: 'owner', displayName: 'Lan', email: null, onProject: true },
          { userId: 'u2', role: 'member', displayName: 'Minh', email: null, onProject: false },
          { userId: 'u3', role: 'viewer', displayName: 'Khách', email: null, onProject: false },
        ],
        seats: [{ id: 's1', title: 'Giám đốc', status: 'active', onProject: true, holder: { type: 'user', userId: 'u1', displayName: 'Lan', email: null } }],
      }),
    ).toBe(true);
    expect(
      hasUnseatedTeamMembers({
        isTeamOrg: true,
        viewerHasSeat: true,
        members: [{ userId: 'u1', role: 'owner', displayName: 'Lan', email: null, onProject: true }],
        seats: [{ id: 's1', title: 'Giám đốc', status: 'active', onProject: true, holder: { type: 'user', userId: 'u1', displayName: 'Lan', email: null } }],
      }),
    ).toBe(false);
  });

  it('filters projects by name, description or owner name', () => {
    const items = [
      { name: 'Quyết toán quý IV', description: 'Chốt hóa đơn', ownerName: 'Nguyễn An' },
      { name: 'Ra mắt cửa hàng', description: 'Đóng gói đơn', ownerName: 'Trần Bình' },
    ];
    expect(filterProjects(items, '')).toHaveLength(2);
    expect(filterProjects(items, 'hóa đơn')).toHaveLength(1);
    expect(filterProjects(items, 'BÌNH')).toHaveLength(1);
  });
});

describe('projects SSR screens & board (#2591)', () => {
  it('renders board columns, AI/human seat badges, taint indicator, overdue tag and disabled checkedOut status select', () => {
    const seats = [seat({})];
    const tasks = [
      card({
        id: 't1',
        title: 'Rà soát hóa đơn AI gửi',
        status: 'in_review',
        assigneePositionId: seats[0]!.id,
        due: '2020-01-01T00:00:00.000Z',
        tainted: true,
        checkedOut: true,
        commentCount: 3,
      }),
      card({
        id: 't2',
        title: 'Nộp tờ khai',
        status: 'todo',
        assigneePositionId: null,
      }),
    ];
    const boardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          view="board"
          tasks={tasks}
          seats={seats}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(boardHtml).toContain('data-testid="project-board"');
    expect(boardHtml).toContain('data-status="todo"');
    expect(boardHtml).toContain('data-status="done"');
    expect(boardHtml).toContain('Rà soát hóa đơn AI gửi');
    expect(boardHtml).toContain('Nội dung bên ngoài');
    expect(boardHtml).toContain('Đồng nghiệp AI đang xử lý');
    expect(boardHtml).toContain('Quá hạn');
    expect(boardHtml).toContain('3');
    // Checked-out task locks drag & column move while unlocked task remains draggable; list status trigger is disabled for t1.
    expect(boardHtml).toContain('data-task-id="t1"');
    expect(boardHtml).toContain('draggable="false"');
    expect(boardHtml).toContain('draggable="true"');
    expect(boardHtml).toContain('data-testid="task-card-menu-trigger"');

    const listHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          view="list"
          tasks={tasks}
          seats={seats}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(listHtml).toContain('data-testid="project-list"');
    expect(listHtml).toContain('data-testid="project-list-row"');
    expect(listHtml).toContain('data-testid="list-row-status-trigger"');
    expect(listHtml).toContain('disabled=""');
  });

  it('renders ProjectsPage list and ProjectDetailPage entity-hidden banner + seat hint banner', () => {
    queryClientState.current.clear();
    const listData: ProjectListResult = {
      canWrite: true,
      truncated: false,
      projects: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          name: 'Chiến dịch Tết',
          description: 'Chuẩn bị hàng hóa',
          ownerUserId: 'u1',
          ownerName: 'Minh',
          status: 'active',
          visibility: 'org',
          memberCount: 2,
          openTaskCount: 4,
          doneTaskCount: 1,
          canManage: true,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-10T00:00:00.000Z',
        },
      ],
    };
    queryClientState.current.setQueryData(['projects', 'list', { status: ['active', 'on_hold', 'done'] }], listData);

    const listPageHtml = renderToStaticMarkup(wrap('vi', <ProjectsPage />));
    expect(listPageHtml).toContain('data-testid="new-project-button"');
    expect(listPageHtml).toContain('data-testid="projects-list"');
    expect(listPageHtml).toContain('Chiến dịch Tết');
    expect(listPageHtml).toContain('20%');

    const boardData: ProjectBoard = {
      project: {
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Chiến dịch Tết',
        description: null,
        ownerUserId: 'u1',
        ownerName: 'Minh',
        status: 'active',
        visibility: 'org',
        canManage: true,
        canWrite: true,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-10T00:00:00.000Z',
      },
      members: [
        { userId: 'u1', role: 'owner', displayName: 'Minh', email: null, onProject: true },
        { userId: 'u2', role: 'member', displayName: 'Hoa', email: null, onProject: false },
      ],
      seats: [],
      isTeamOrg: true,
      viewerHasSeat: false,
      tasks: [card({ id: 't1', title: 'Kiểm kho chi nhánh HN' })],
      totalVisible: 1,
      hiddenByEntityCount: 2,
      truncated: false,
    };
    queryClientState.current.setQueryData(
      ['projects', 'board', { projectId: '00000000-0000-4000-8000-000000000001' }],
      boardData,
    );

    queryClientState.current.setQueryData(['notes', 'panel', { targetType: 'projects.project', targetId: '00000000-0000-4000-8000-000000000001' }], {
      pinned: [],
      latest: [],
      todos: [
        {
          id: 'todo-1',
          title: 'Check vendor contract',
          status: 'open',
          position: 1,
          priority: 4,
          tags: [],
          listId: null,
          sectionId: null,
          dueOn: '2026-11-20',
          dueAt: '2026-11-20T16:59:59.000Z',
          dueTime: null,
          deadlineDate: null,
          durationMinutes: null,
          calendarEventId: null,
          timeZone: 'Asia/Ho_Chi_Minh',
          remindAt: null,
          group: 'week',
          overdue: false,
          steps: { done: 0, total: 0 },
          sourceNoteId: null,
          sourceNote: null,
          taskId: null,
          revision: 1,
          createdAt: '2026-11-10T00:00:00.000Z',
          updatedAt: '2026-11-10T00:00:00.000Z',
          doneAt: null,
          deletedAt: null,
        },
      ],
    });

    const detailHtml = renderToStaticMarkup(wrap('vi', <ProjectDetailPage />));
    expect(detailHtml).toContain('data-testid="hidden-entity-banner"');
    expect(detailHtml).toContain('2');
    expect(detailHtml).toContain('data-testid="seat-hint-banner"');
    expect(detailHtml).toContain('data-testid="view-toggle-board"');
    expect(detailHtml).toContain('data-testid="view-toggle-list"');
    expect(detailHtml).toContain('data-testid="project-filter-button"');
    expect(detailHtml).toContain('data-testid="project-display-button"');
    expect(detailHtml).not.toContain('data-testid="project-active-filters-strip"');
    expect(detailHtml).toContain('data-testid="move-task-up"');
    expect(detailHtml).toContain('data-testid="move-task-down"');
    expect(detailHtml).toContain('Kiểm kho chi nhánh HN');
    expect(detailHtml).toContain('data-testid="view-toggle-notes"');

    const notesTabHtml = renderToStaticMarkup(wrap('vi', <ProjectDetailView initialView="notes" />));
    expect(notesTabHtml).toContain('data-testid="panel-todos"');
    expect(notesTabHtml).toContain('Check vendor contract');

    const customSortHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          view="board"
          tasks={[card({ id: 't1' }), card({ id: 't2' })]}
          seats={[]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          customSortActive
          onMoveStatus={() => undefined}
          onReorderTask={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(customSortHtml).toContain('data-testid="reorder-disabled-hint"');

    authState.modules = ['projects'];
    const withoutNotesHtml = renderToStaticMarkup(wrap('vi', <ProjectDetailView initialView="notes" />));
    expect(withoutNotesHtml).not.toContain('data-testid="panel-todos"');
    expect(withoutNotesHtml).not.toContain('data-testid="view-toggle-notes"');
    authState.modules = ['projects', 'notes'];
  });

  it('excludes org members not assigned to the project from otherMemberCount and renders AI badge on tainted project notes (#2609)', () => {
    expect(
      countOtherProjectMembers(
        [
          { userId: 'u1', onProject: true },
          { userId: 'u2', onProject: false },
          { userId: 'u3', onProject: false },
        ],
        'u1',
      ),
    ).toBe(0);
    expect(
      countOtherProjectMembers(
        [
          { userId: 'u1', onProject: true },
          { userId: 'u2', onProject: true },
          { userId: 'u3', onProject: false },
        ],
        'u1',
      ),
    ).toBe(1);
    expect(countOtherProjectMembers([{ userId: 'u2', onProject: true }], null)).toBeUndefined();

    queryClientState.current.setQueryData(
      ['notes', 'panel', { targetType: 'projects.project', targetId: '00000000-0000-4000-8000-000000000001' }],
      {
        pinned: [],
        latest: [
          {
            id: '40000000-0000-4000-8000-000000000001',
            authorUserId: 'u1',
            mine: true,
            visibility: 'org',
            title: 'Báo cáo tuần từ AI',
            tags: ['bao-cao-tuan'],
            pinned: false,
            tainted: true,
            revision: 1,
            createdAt: '2026-11-16T00:00:00.000Z',
            updatedAt: '2026-11-16T00:00:00.000Z',
            archivedAt: null,
            deletedAt: null,
          },
          {
            id: '40000000-0000-4000-8000-000000000002',
            authorUserId: 'u1',
            mine: true,
            visibility: 'org',
            title: 'Ghi chú thủ công',
            tags: ['bao-cao-tuan'],
            pinned: false,
            tainted: false,
            revision: 1,
            createdAt: '2026-11-15T00:00:00.000Z',
            updatedAt: '2026-11-15T00:00:00.000Z',
            archivedAt: null,
            deletedAt: null,
          },
        ],
        todos: [],
      },
    );

    const html = renderToStaticMarkup(wrap('vi', <ProjectDetailView initialView="notes" />));
    expect(html).toContain('data-testid="note-ai-badge"');
    expect(html).toContain('data-tainted="true"');
    expect(html).toContain('data-tainted="false"');
    expect(html).toContain('border-proposal');
  });

  it('scopes board placeholder and queued rollback snapshots to the matching project and queryKey (#2610)', () => {
    const projectA: ProjectBoard = {
      project: {
        id: '00000000-0000-4000-8000-00000000000a',
        name: 'Dự án A',
        description: null,
        status: 'active',
        visibility: 'org',
        ownerUserId: 'u1',
        ownerName: 'Minh',
        canWrite: true,
        canManage: true,
        createdAt: '2026-11-10T00:00:00.000Z',
        updatedAt: '2026-11-10T00:00:00.000Z',
      },
      members: [],
      seats: [],
      isTeamOrg: false,
      viewerHasSeat: true,
      tasks: [card({ id: 't1', title: 'Task A' })],
      totalVisible: 1,
      hiddenByEntityCount: 0,
      truncated: false,
    };
    const projectB: ProjectBoard = {
      ...projectA,
      project: { ...projectA.project, id: '00000000-0000-4000-8000-00000000000b', name: 'Dự án B' },
      tasks: [card({ id: 't2', title: 'Task B' })],
    };

    expect(boardPlaceholderForProject(projectA, projectA.project.id)).toBe(projectA);
    expect(boardPlaceholderForProject(projectA, projectB.project.id)).toBeUndefined();
    expect(boardPlaceholderForProject(undefined, projectB.project.id)).toBeUndefined();

    // Navigating to an uncached project does not display cached tasks from another project.
    queryClientState.current.clear();
    queryClientState.current.setQueryData(['projects', 'board', { projectId: projectB.project.id }], projectB);
    const uncachedHtml = renderToStaticMarkup(wrap('vi', <ProjectDetailPage />));
    expect(uncachedHtml).not.toContain('Dự án B');
    expect(uncachedHtml).not.toContain('Task B');

    const tracker = createBoardBatchTracker<readonly string[]>();

    // Single failure on a key restores the pre-batch snapshot for that key.
    const single = tracker.begin('k1', ['k1'], projectA);
    expect(tracker.rollbackOnFailure(single)).toBe(projectA);
    expect(tracker.finish(single)).toEqual({ queryDrained: true });

    // An earlier committed mutation in the same batch suppresses pre-batch snapshot restore so drain refresh reconciles.
    const first = tracker.begin('k1', ['k1'], projectA);
    const second = tracker.begin('k1', ['k1'], projectB);
    expect(second.state.rollback).toBe(projectA);
    tracker.markSucceeded(first);
    expect(tracker.finish(first)).toEqual({ queryDrained: false });
    expect(tracker.rollbackOnFailure(second)).toBeUndefined();
    expect(tracker.finish(second)).toEqual({ queryDrained: true });

    // Different filter queryKeys track snapshots independently without cross-contaminating.
    const unfiltered = tracker.begin('k-all', ['k-all'], projectA);
    const filtered = tracker.begin('k-todo', ['k-todo'], projectB);
    expect(tracker.rollbackOnFailure(filtered)).toBe(projectB);
    expect(tracker.finish(filtered)).toEqual({ queryDrained: false });
    expect(tracker.rollbackOnFailure(unfiltered)).toBe(projectA);
    expect(tracker.finish(unfiltered)).toEqual({ queryDrained: true });
  });

  it('keeps committed cross-column status when placement reorder fails and binds queued moves to captured org slug (#2610)', async () => {
    const baseBoard: ProjectBoard = {
      project: {
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Dự án A',
        description: null,
        status: 'active',
        visibility: 'org',
        ownerUserId: 'u1',
        ownerName: 'Minh',
        canWrite: true,
        canManage: true,
        createdAt: '2026-11-10T00:00:00.000Z',
        updatedAt: '2026-11-10T00:00:00.000Z',
      },
      members: [],
      seats: [],
      isTeamOrg: false,
      viewerHasSeat: true,
      tasks: [
        card({ id: 't1', title: 'Task 1', status: 'todo' }),
        card({ id: 't2', title: 'Task 2', status: 'done' }),
      ],
      totalVisible: 2,
      hiddenByEntityCount: 0,
      truncated: false,
    };

    // Cross-column drop: setTaskStatus succeeds then reorderTask fails -> do NOT revert cache back to todo.
    const queue = createBoardMutationQueue();
    let cached = baseBoard;
    const setBoardCalls: ProjectBoard[] = [];
    const errors: unknown[] = [];
    let refreshed = 0;

    await queue.enqueue({
      slug: 'org-a',
      projectId: baseBoard.project.id,
      queryKey: ['projects', 'board', { projectId: baseBoard.project.id }],
      keyHash: 'board-org-a',
      clientForOrg: () => ({
        setTaskStatus: () => Promise.resolve({}),
        reorderTask: () => Promise.reject(new Error('409 reorder conflict')),
      }),
      getBoard: () => cached,
      setBoard: (_key, next) => {
        cached = next;
        setBoardCalls.push(next);
      },
      cancelQueries: () => undefined,
      refreshQueries: () => {
        refreshed += 1;
      },
      isActiveContext: () => true,
      onError: (err) => errors.push(err),
      optimisticUpdate: (items) => optimisticMoveTask(items, 't1', 'done', { place: 'before', anchorId: 't2' }),
      mutationFn: (orgClient, markCommitted) =>
        commitBoardStatusMove(
          orgClient,
          { projectId: baseBoard.project.id, taskId: 't1', nextStatus: 'done', placement: { place: 'before', anchorId: 't2' } },
          markCommitted,
        ),
    });

    expect(setBoardCalls).toHaveLength(1);
    expect(cached.tasks.find((t) => t.id === 't1')?.status).toBe('done');
    expect(errors).toHaveLength(1);
    expect(refreshed).toBe(1);

    // If setTaskStatus itself fails before committing, the pre-move todo snapshot IS restored cleanly.
    cached = baseBoard;
    const rollbackCalls: ProjectBoard[] = [];
    await queue.enqueue({
      slug: 'org-a',
      projectId: baseBoard.project.id,
      queryKey: ['projects', 'board', { projectId: baseBoard.project.id }],
      keyHash: 'board-org-a-2',
      clientForOrg: () => ({
        setTaskStatus: () => Promise.reject(new Error('network down')),
        reorderTask: () => Promise.resolve({}),
      }),
      getBoard: () => cached,
      setBoard: (_key, next) => {
        cached = next;
        rollbackCalls.push(next);
      },
      cancelQueries: () => undefined,
      refreshQueries: () => {
        refreshed += 1;
      },
      isActiveContext: () => true,
      onError: () => undefined,
      optimisticUpdate: (items) => optimisticMoveTask(items, 't1', 'done', { place: 'before', anchorId: 't2' }),
      mutationFn: (orgClient, markCommitted) =>
        commitBoardStatusMove(
          orgClient,
          { projectId: baseBoard.project.id, taskId: 't1', nextStatus: 'done', placement: { place: 'before', anchorId: 't2' } },
          markCommitted,
        ),
    });

    expect(rollbackCalls).toHaveLength(2);
    expect(cached.tasks.find((t) => t.id === 't1')?.status).toBe('todo');

    // Queued moves capture the org slug at enqueue time and ignore later org switches.
    const switchQueue = createBoardMutationQueue();
    let activeSlug = 'org-a';
    const seenClientSlugs: string[] = [];
    const seenReorderCalls: Array<{ slug: string; taskId: string }> = [];
    let releaseFirstMove!: () => void;
    const firstMoveGate = new Promise<void>((resolve) => {
      releaseFirstMove = resolve;
    });
    const makeOrgClient = (clientSlug: string): BoardOrderClient => {
      seenClientSlugs.push(clientSlug);
      return {
        setTaskStatus: async () => {
          if (seenClientSlugs.length === 1) await firstMoveGate;
        },
        reorderTask: (input) => {
          seenReorderCalls.push({ slug: clientSlug, taskId: input.taskId });
          return Promise.resolve({});
        },
      };
    };

    const p1 = switchQueue.enqueue({
      slug: activeSlug,
      projectId: baseBoard.project.id,
      queryKey: ['projects', 'board', { projectId: baseBoard.project.id }],
      keyHash: 'board-switch',
      clientForOrg: makeOrgClient,
      getBoard: () => cached,
      setBoard: () => undefined,
      cancelQueries: () => undefined,
      refreshQueries: () => undefined,
      isActiveContext: (s, pid) => s === activeSlug && pid === baseBoard.project.id,
      onError: () => undefined,
      optimisticUpdate: (items) => [...items],
      mutationFn: (orgClient, markCommitted) =>
        commitBoardStatusMove(
          orgClient,
          { projectId: baseBoard.project.id, taskId: 't1', nextStatus: 'done', placement: { place: 'before', anchorId: 't2' } },
          markCommitted,
        ),
    });

    const p2 = switchQueue.enqueue({
      slug: activeSlug,
      projectId: baseBoard.project.id,
      queryKey: ['projects', 'board', { projectId: baseBoard.project.id }],
      keyHash: 'board-switch',
      clientForOrg: makeOrgClient,
      getBoard: () => cached,
      setBoard: () => undefined,
      cancelQueries: () => undefined,
      refreshQueries: () => undefined,
      isActiveContext: (s, pid) => s === activeSlug && pid === baseBoard.project.id,
      onError: () => undefined,
      optimisticUpdate: (items) => [...items],
      mutationFn: async (orgClient, markCommitted) => {
        await orgClient.reorderTask({
          projectId: baseBoard.project.id,
          taskId: 't2',
          place: 'before',
          anchorId: 't1',
          idempotencyKey: 'k-2',
        });
        markCommitted();
      },
    });

    // Switch active organization while move 1 is blocked and move 2 is still queued.
    activeSlug = 'org-b';
    releaseFirstMove();
    await Promise.all([p1, p2]);

    expect(seenClientSlugs).toEqual(['org-a', 'org-a']);
    expect(seenReorderCalls).toEqual([
      { slug: 'org-a', taskId: 't1' },
      { slug: 'org-a', taskId: 't2' },
    ]);

    // boardOrderClientForOrg pins clientForOrg(slug) via createTanstackQueryUtils (#2610).
    const called: Array<{ slug: string; path: string; input: unknown }> = [];
    const scopedClient = boardOrderClientForOrg(
      'org-pinned',
      ((targetSlug: string) => ({
        tasks: {
          setStatus: (input: unknown) => {
            called.push({ slug: targetSlug, path: 'tasks.setStatus', input });
            return Promise.resolve({ ok: true });
          },
        },
        projects: {
          reorderTask: (input: unknown) => {
            called.push({ slug: targetSlug, path: 'projects.reorderTask', input });
            return Promise.resolve({ ok: true });
          },
        },
      })) as unknown as Parameters<typeof boardOrderClientForOrg>[1],
    );
    await scopedClient.setTaskStatus({ id: 't1', status: 'done', idempotencyKey: 'k-3' });
    await scopedClient.reorderTask({
      projectId: baseBoard.project.id,
      taskId: 't1',
      place: 'before',
      anchorId: 't2',
      idempotencyKey: 'k-4',
    });
    expect(called).toEqual([
      { slug: 'org-pinned', path: 'tasks.setStatus', input: { id: 't1', status: 'done', idempotencyKey: 'k-3' } },
      {
        slug: 'org-pinned',
        path: 'projects.reorderTask',
        input: { projectId: baseBoard.project.id, taskId: 't1', place: 'before', anchorId: 't2', idempotencyKey: 'k-4' },
      },
    ]);
  });

  it('renders private lock badge, member count pill, and visibility selector notices (#2604)', () => {
    const qc = queryClientState.current;
    qc.clear();
    const privateId = '00000000-0000-4000-8000-000000000009';
    const listData: ProjectListResult = {
      canWrite: true,
      truncated: false,
      projects: [
        {
          id: privateId,
          name: 'Chiến lược M&A',
          description: 'Tài liệu bảo mật',
          ownerUserId: 'u1',
          ownerName: 'Minh',
          status: 'active',
          visibility: 'private',
          memberCount: 2,
          openTaskCount: 1,
          doneTaskCount: 0,
          canManage: true,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-12T00:00:00.000Z',
        },
      ],
    };
    qc.setQueryData(['projects', 'list', { status: ['active', 'on_hold', 'done'] }], listData);

    const listHtml = renderToStaticMarkup(wrap('vi', <ProjectsPage />));
    expect(listHtml).toContain('data-testid="project-private-badge"');
    expect(listHtml).toContain('Riêng tư');
    expect(listHtml).toContain('data-testid="project-member-count-pill"');
    expect(listHtml).toContain('2 thành viên');

    const boardData: ProjectBoard = {
      project: {
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Chiến lược M&A',
        description: null,
        ownerUserId: 'u1',
        ownerName: 'Minh',
        status: 'active',
        visibility: 'private',
        canManage: true,
        canWrite: true,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-12T00:00:00.000Z',
      },
      members: [
        { userId: 'u1', role: 'owner', displayName: 'Minh', email: null, onProject: true },
        { userId: 'u2', role: 'member', displayName: 'Lan', email: null, onProject: true },
        { userId: 'u3', role: 'member', displayName: 'Hoa', email: null, onProject: false },
      ],
      seats: [],
      isTeamOrg: true,
      viewerHasSeat: true,
      tasks: [],
      totalVisible: 0,
      hiddenByEntityCount: 0,
      truncated: false,
    };
    qc.setQueryData(['projects', 'board', { projectId: '00000000-0000-4000-8000-000000000001' }], boardData);

    const detailHtml = renderToStaticMarkup(wrap('vi', <ProjectDetailPage />));
    expect(detailHtml).toContain('data-testid="project-detail-private-badge"');
    expect(detailHtml).toContain('data-testid="project-actions-menu-trigger"');

    const orgNoticeHtml = renderToStaticMarkup(
      wrap('vi', <ProjectVisibilityField id="vis-org" value="org" onChange={() => undefined} />),
    );
    expect(orgNoticeHtml).toContain('data-visibility="org"');
    expect(orgNoticeHtml).toContain('Mọi thành viên trong tổ chức đều thấy dự án này');
    expect(orgNoticeHtml).toContain('[&amp;&gt;select]:min-h-11');

    const privateNoticeHtml = renderToStaticMarkup(
      wrap('en', <ProjectVisibilityField id="vis-priv" value="private" onChange={() => undefined} />),
    );
    expect(privateNoticeHtml).toContain('data-visibility="private"');
    expect(privateNoticeHtml).toContain('Only organization owners, admins, and invited project members');

    const unchangedDetails = buildProjectDetailsUpdateInput({
      projectId: '00000000-0000-4000-8000-000000000001',
      name: 'Chiến dịch Tết',
      description: null,
      visibility: 'org',
      currentVisibility: 'org',
      cyclesEnabled: false,
      cycleDurationWeeks: 2,
      pointsEnabled: false,
    });
    expect('visibility' in unchangedDetails).toBe(false);

    const changedDetails = buildProjectDetailsUpdateInput({
      projectId: '00000000-0000-4000-8000-000000000001',
      name: 'Chiến dịch Tết',
      description: null,
      visibility: 'private',
      currentVisibility: 'org',
      cyclesEnabled: false,
      cycleDurationWeeks: 2,
      pointsEnabled: false,
    });
    expect(changedDetails.visibility).toBe('private');
  });

  it('decouples Timeline filters and Time task pickers from Board filters (#4462)', async () => {
    const projectId = '00000000-0000-4000-8000-000000000001';
    const seatA = '20000000-0000-4000-8000-000000000001';
    const seatB = '20000000-0000-4000-8000-000000000002';

    const boardInput = buildProjectBoardInput({
      projectId,
      positionId: seatA,
      includeCancelled: true,
      cycleFilter: { mode: 'active' },
      filters: { v: 1, all: [{ field: 'search', op: 'contains', value: 'Hoa don' }] },
      sort: null,
    });
    expect(boardInput.positionId).toBe(seatA);
    expect(boardInput.includeCancelled).toBe(true);

    const timelineInput = buildProjectTimelineInput({
      projectId,
      positionId: seatB,
      includeCancelled: false,
    });
    expect(timelineInput).toEqual({ projectId, positionId: seatB });

    const taskA = card({ id: 't-a', title: 'Hoa don thang 11' });
    const taskB = card({ id: 't-b', title: 'Bao cao quy IV' });
    expect(
      resolveTimeTabTasks({ boardFiltered: true, boardTasks: [taskA], unfilteredTasks: undefined }),
    ).toEqual([]);
    expect(
      resolveTimeTabTasks({ boardFiltered: true, boardTasks: [taskA], unfilteredTasks: [taskA, taskB] }),
    ).toEqual([taskA, taskB]);
    expect(
      resolveTimeTabTasks({ boardFiltered: false, boardTasks: [taskA, taskB], unfilteredTasks: undefined }),
    ).toEqual([taskA, taskB]);

    // SSR: Timeline view keeps its own seat filter & includeCancelled controls visible (>= 44px on mobile).
    const qc = queryClientState.current;
    qc.clear();
    const boardData: ProjectBoard = {
      project: {
        id: projectId,
        name: 'Dự án Q4',
        description: null,
        ownerUserId: 'u1',
        ownerName: 'Minh',
        status: 'active',
        visibility: 'org',
        canManage: true,
        canWrite: true,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-12T00:00:00.000Z',
      },
      members: [],
      seats: [seat({ id: seatA, title: 'Kế toán' })],
      isTeamOrg: false,
      viewerHasSeat: true,
      tasks: [taskA, taskB],
      totalVisible: 2,
      hiddenByEntityCount: 0,
      truncated: false,
    };
    qc.setQueryData(['projects', 'board', { projectId }], boardData);

    const timelineHtml = await renderLazyToStaticMarkup(wrap('vi', <ProjectDetailView initialView="timeline" />));
    expect(timelineHtml).toContain('data-testid="project-filter-button"');
    expect(timelineHtml).toContain('data-testid="project-display-button"');
    expect(timelineHtml).toContain('min-h-11');

    const timeHtml = await renderLazyToStaticMarkup(wrap('vi', <ProjectDetailView initialView="time" />));
    expect(timeHtml).toContain('data-testid="project-time-tab"');
    expect(timeHtml).toContain('Hoa don thang 11');
    expect(timeHtml).toContain('Bao cao quy IV');
  });
});
