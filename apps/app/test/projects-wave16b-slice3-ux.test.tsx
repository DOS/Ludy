// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Wave 16B Slice 3 (#7977): Inline click-to-edit metadata popovers,
// keyboard-first Board/List shortcuts, per-task quick Vy assist trigger, and shortcuts legend dialog.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectMilestone, ProjectSeat, ProjectTaskCard } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  isEditableShortcutTarget,
  isImeComposingEvent,
  resolveProjectBoardShortcutAction,
  stepActiveTaskIndex,
  type ShortcutTargetLike,
} from '../src/lib/project-board-shortcuts.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => vi.fn(),
    useLocation: () => ({ pathname: '/demo-org/projects/00000000-0000-4000-8000-000000000001', searchStr: '' }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) =>
      createElement('a', { href: to ?? '#', ...rest }, children),
  };
});

const {
  InlineAssigneeEditor,
  InlineDueDateEditor,
  InlineMilestoneEditor,
  InlinePriorityEditor,
} = await import('../src/components/project-inline-meta-editors.tsx');
const { ProjectShortcutsDialog } = await import('../src/components/project-shortcuts-dialog.tsx');
const { ProjectBoardView } = await import('../src/components/project-board.tsx');

const qc = new QueryClient();
const PROJECT_ID = '00000000-0000-4000-8000-000000000001';

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const SEAT_MINH: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000011',
  title: 'Kỹ sư Frontend',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u-minh', displayName: 'Minh', email: 'minh@example.com' },
};

const MILESTONE_V1: ProjectMilestone = {
  id: '00000000-0000-4000-8000-000000000201',
  projectId: PROJECT_ID,
  name: 'Ra mắt v1',
  description: null,
  status: 'open',
  targetOn: '2026-12-25',
  sortKey: 'a1',
  taskCount: 1,
  doneTaskCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function sampleTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    title: 'Kiểm thử phím tắt và chỉnh sửa nhanh',
    description: null,
    status: 'todo',
    columnId: null,
    assigneePositionId: SEAT_MINH.id,
    due: '2026-12-28T16:59:00.000Z',
    startOn: null,
    tainted: false,
    checkedOut: false,
    commentCount: 0,
    checklist: [],
    priority: 'high',
    issueType: 'task',
    milestoneId: MILESTONE_V1.id,
    milestoneName: MILESTONE_V1.name,
    labels: [],
    cycleId: null,
    storyPoints: null,
    taskKey: 'LUD-101',
    parentTaskId: null,
    subIssueCount: 0,
    subIssueDoneCount: 0,
    attachmentCount: 0,
    openBlockerCount: 0,
    blockingCount: 0,
    recurrence: null,
    customFields: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    addedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function mockTarget(overrides: Partial<ShortcutTargetLike> = {}): ShortcutTargetLike {
  return {
    tagName: 'DIV',
    isContentEditable: false,
    getAttribute: () => null,
    closest: () => null,
    ...overrides,
  };
}

describe('Wave 16B Slice 3: keyboard shortcuts helpers (#7977)', () => {
  it('detects editable controls, contenteditable, and overlays as ignored targets', () => {
    expect(isEditableShortcutTarget(null)).toBe(false);
    expect(isEditableShortcutTarget(mockTarget({ tagName: 'DIV' }))).toBe(false);
    expect(isEditableShortcutTarget(mockTarget({ tagName: 'INPUT' }))).toBe(true);
    expect(isEditableShortcutTarget(mockTarget({ tagName: 'TEXTAREA' }))).toBe(true);
    expect(isEditableShortcutTarget(mockTarget({ tagName: 'SELECT' }))).toBe(true);
    expect(isEditableShortcutTarget(mockTarget({ isContentEditable: true }))).toBe(true);
    expect(isEditableShortcutTarget(mockTarget({ getAttribute: (n) => (n === 'contenteditable' ? 'true' : null) }))).toBe(true);
    expect(isEditableShortcutTarget(mockTarget({ closest: (sel) => (sel.includes('[role="dialog"]') ? {} : null) }))).toBe(true);
  });

  it('dispatches all Board/List shortcuts and ignores modifier keys or editable targets', () => {
    const bodyTarget = mockTarget({ tagName: 'BODY' });
    expect(resolveProjectBoardShortcutAction({ key: 'c', target: bodyTarget })).toBe('new_task');
    expect(resolveProjectBoardShortcutAction({ key: '/', target: bodyTarget })).toBe('focus_search');
    expect(resolveProjectBoardShortcutAction({ key: 'j', target: bodyTarget })).toBe('next_task');
    expect(resolveProjectBoardShortcutAction({ key: 'k', target: bodyTarget })).toBe('prev_task');
    expect(resolveProjectBoardShortcutAction({ key: 'Enter', target: bodyTarget })).toBe('edit_task');
    expect(resolveProjectBoardShortcutAction({ key: 'e', target: bodyTarget })).toBe('edit_task');
    expect(resolveProjectBoardShortcutAction({ key: 'x', target: bodyTarget })).toBe('toggle_select');
    expect(resolveProjectBoardShortcutAction({ key: 'f', target: bodyTarget })).toBe('toggle_filter');
    expect(resolveProjectBoardShortcutAction({ key: 'd', target: bodyTarget })).toBe('toggle_display');
    expect(resolveProjectBoardShortcutAction({ key: 'b', target: bodyTarget })).toBe('view_board');
    expect(resolveProjectBoardShortcutAction({ key: 'l', target: bodyTarget })).toBe('view_list');
    expect(resolveProjectBoardShortcutAction({ key: '[', target: bodyTarget })).toBe('move_col_prev');
    expect(resolveProjectBoardShortcutAction({ key: ']', target: bodyTarget })).toBe('move_col_next');
    expect(resolveProjectBoardShortcutAction({ key: 'v', target: bodyTarget })).toBe('open_vy');
    expect(resolveProjectBoardShortcutAction({ key: '?', shiftKey: true, target: bodyTarget })).toBe('toggle_shortcuts');

    // Modifier keys must be ignored.
    expect(resolveProjectBoardShortcutAction({ key: 'c', metaKey: true, target: bodyTarget })).toBeNull();
    expect(resolveProjectBoardShortcutAction({ key: 'c', ctrlKey: true, target: bodyTarget })).toBeNull();
    expect(resolveProjectBoardShortcutAction({ key: 'c', altKey: true, target: bodyTarget })).toBeNull();
    expect(resolveProjectBoardShortcutAction({ key: '?', ctrlKey: true, target: bodyTarget })).toBeNull();

    // Editable targets and open dialogs must be ignored (except `?` toggling the shortcuts dialog itself).
    const inputTarget = mockTarget({ tagName: 'INPUT' });
    expect(resolveProjectBoardShortcutAction({ key: 'j', target: inputTarget })).toBeNull();
    expect(resolveProjectBoardShortcutAction({ key: '?', shiftKey: true, target: inputTarget })).toBeNull();
    expect(resolveProjectBoardShortcutAction({ key: 'c', target: bodyTarget }, { hasOpenOverlay: true })).toBeNull();
    expect(
      resolveProjectBoardShortcutAction(
        {
          key: '?',
          shiftKey: true,
          target: mockTarget({ closest: (sel) => (sel.includes('[role="dialog"]') ? {} : null) }),
        },
        { shortcutsDialogOpen: true, hasOpenOverlay: true },
      ),
    ).toBe('toggle_shortcuts');

    // Enter on a native button/link should not be hijacked.
    expect(resolveProjectBoardShortcutAction({ key: 'Enter', target: mockTarget({ tagName: 'BUTTON' }) })).toBeNull();
    expect(resolveProjectBoardShortcutAction({ key: 'Enter', target: mockTarget({ tagName: 'A' }) })).toBeNull();

    // Active Vietnamese Telex/VNI IME composition events must never fire shortcuts (#10253).
    expect(isImeComposingEvent({ key: 'c', isComposing: true })).toBe(true);
    expect(isImeComposingEvent({ key: 'c', keyCode: 229 })).toBe(true);
    expect(isImeComposingEvent({ key: 'Process' })).toBe(true);
    expect(isImeComposingEvent({ key: 'Dead' })).toBe(true);
    expect(isImeComposingEvent({ key: 'c', nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeComposingEvent({ key: 'c', nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isImeComposingEvent({ key: 'c', isComposing: false, keyCode: 67 })).toBe(false);

    expect(resolveProjectBoardShortcutAction({ key: 'c', isComposing: true, target: bodyTarget })).toBeNull();
    expect(resolveProjectBoardShortcutAction({ key: 'j', keyCode: 229, target: bodyTarget })).toBeNull();
    expect(resolveProjectBoardShortcutAction({ key: 'Process', target: bodyTarget })).toBeNull();
    expect(resolveProjectBoardShortcutAction({ key: 'Dead', target: bodyTarget })).toBeNull();
    expect(
      resolveProjectBoardShortcutAction({ key: '?', shiftKey: true, isComposing: true, target: bodyTarget }),
    ).toBeNull();
  });

  it('steps active task index cleanly within bounds', () => {
    const ids = ['t1', 't2', 't3'];
    expect(stepActiveTaskIndex([], null, 'next')).toBeNull();
    expect(stepActiveTaskIndex(ids, null, 'next')).toBe('t1');
    expect(stepActiveTaskIndex(ids, null, 'prev')).toBe('t3');
    expect(stepActiveTaskIndex(ids, 't1', 'next')).toBe('t2');
    expect(stepActiveTaskIndex(ids, 't3', 'next')).toBe('t3');
    expect(stepActiveTaskIndex(ids, 't1', 'prev')).toBe('t1');
    expect(stepActiveTaskIndex(ids, 't2', 'prev')).toBe('t1');
    expect(stepActiveTaskIndex(ids, 'missing', 'next')).toBe('t1');
  });
});

describe('Wave 16B Slice 3: Inline metadata editors & shortcuts dialog SSR (#7977)', () => {
  it('renders interactive buttons when editable and static non-button badges when read-only or checkedOut', () => {
    const task = sampleTask();
    const editableHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <div>
          <InlinePriorityEditor task={task} projectId={PROJECT_ID} canEdit />
          <InlineAssigneeEditor task={task} seats={[SEAT_MINH]} canEdit />
          <InlineMilestoneEditor task={task} projectId={PROJECT_ID} milestones={[MILESTONE_V1]} canEdit />
          <InlineDueDateEditor task={task} canEdit />
        </div>,
      ),
    );
    expect(editableHtml).toContain('data-testid="task-priority-badge"');
    expect(editableHtml).toContain('data-testid="task-assignee-chip"');
    expect(editableHtml).toContain('data-testid="task-milestone-badge"');
    expect(editableHtml).toContain('data-testid="task-due-badge"');
    expect(editableHtml).toContain('<button');

    const readOnlyHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <div>
          <InlinePriorityEditor task={task} projectId={PROJECT_ID} canEdit={false} />
          <InlineAssigneeEditor task={task} seats={[SEAT_MINH]} canEdit={false} />
          <InlineMilestoneEditor task={task} projectId={PROJECT_ID} milestones={[MILESTONE_V1]} canEdit={false} />
          <InlineDueDateEditor task={task} canEdit={false} />
        </div>,
      ),
    );
    expect(readOnlyHtml).toContain('data-testid="task-priority-badge"');
    expect(readOnlyHtml).toContain('data-testid="task-assignee-chip"');
    expect(readOnlyHtml).toContain('data-testid="task-milestone-badge"');
    expect(readOnlyHtml).toContain('data-testid="task-due-badge"');
    expect(readOnlyHtml).not.toContain('<button');

    const checkedOutTask = sampleTask({ checkedOut: true });
    const checkedOutHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <div>
          <InlinePriorityEditor task={checkedOutTask} projectId={PROJECT_ID} canEdit />
          <InlineAssigneeEditor task={checkedOutTask} seats={[SEAT_MINH]} canEdit />
          <InlineMilestoneEditor task={checkedOutTask} projectId={PROJECT_ID} milestones={[MILESTONE_V1]} canEdit />
          <InlineDueDateEditor task={checkedOutTask} canEdit />
        </div>,
      ),
    );
    expect(checkedOutHtml).not.toContain('<button');
  });

  it('renders active keyboard ring and quick Vy affordance on Board cards and List overflow menus', () => {
    const task = sampleTask();
    const boardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="board"
          tasks={[task]}
          seats={[SEAT_MINH]}
          milestones={[MILESTONE_V1]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          activeTaskId={task.id}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onQuickVyTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(boardHtml).toContain('data-kbd-active="true"');
    expect(boardHtml).toContain('data-testid="task-quick-vy-button"');

    // On List view, quick actions including @Vy live inside the row overflow menu so rows stay single-line.
    const listHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="list"
          tasks={[task]}
          seats={[SEAT_MINH]}
          milestones={[MILESTONE_V1]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          activeTaskId={task.id}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onQuickVyTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(listHtml).toContain('data-kbd-active="true"');
    expect(listHtml).toContain('data-testid="list-row-menu-trigger"');
  });

  it('renders ProjectShortcutsDialog without throwing in SSR', () => {
    const html = renderToStaticMarkup(
      wrap('vi', <ProjectShortcutsDialog open onOpenChange={() => undefined} />),
    );
    expect(typeof html).toBe('string');
  });

  it('guards Projects List row wrapping, title min-width, assignee truncation, and >=24px desktop target sizes (#11790)', () => {
    const extractClassByTestId = (html: string, testId: string): string => {
      const tagMatch = html.match(new RegExp(`<[^>]+data-testid="${testId}"[^>]*>`));
      expect(tagMatch, `expected element with data-testid="${testId}"`).toBeTruthy();
      const classMatch = tagMatch![0].match(/class="([^"]+)"/);
      expect(classMatch, `expected class attribute on data-testid="${testId}"`).toBeTruthy();
      return classMatch![1]!;
    };

    const longEmailSeat: ProjectSeat = {
      id: '00000000-0000-4000-8000-000000000012',
      title: 'Trưởng nhóm kỹ thuật',
      status: 'active',
      onProject: true,
      holder: {
        type: 'user',
        userId: 'u-lead',
        displayName: '',
        email: 'e2e-proj-w22-motion-1797938691571-948210@example.com',
      },
    };
    const task = sampleTask({
      assigneePositionId: longEmailSeat.id,
      priority: 'high',
      milestoneId: MILESTONE_V1.id,
      milestoneName: MILESTONE_V1.name,
      due: '2027-07-20T12:00:00.000Z',
    });

    const listHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="list"
          tasks={[task]}
          seats={[longEmailSeat]}
          milestones={[MILESTONE_V1]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onToggleTaskSelect={() => undefined}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );

    // List rows must wrap instead of forcing sm:flex-nowrap so wide metadata never obscures list-row-status-trigger.
    const rowClass = extractClassByTestId(listHtml, 'project-list-row');
    expect(rowClass).toContain('flex-wrap');
    expect(rowClass).not.toContain('sm:flex-nowrap');
    expect(listHtml).not.toContain('sm:flex-nowrap');

    // Left title group reserves space for checkbox + status trigger + title; right metadata group stays bounded.
    expect(listHtml).toContain('flex min-w-0 flex-1 items-center gap-1.5 sm:min-w-48');
    expect(listHtml).toContain(
      'flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5 max-sm:w-full max-sm:justify-between',
    );
    expect(listHtml).toContain('inline-flex min-h-11 min-w-0 items-center rounded text-sm font-medium');
    expect(listHtml).toContain('md:min-h-6');

    // Interactive Base UI triggers meet WCAG 2.2 AA 24x24px minimum on desktop and 44px on mobile.
    const statusTriggerClass = extractClassByTestId(listHtml, 'list-row-status-trigger');
    expect(statusTriggerClass).toContain('size-11');
    expect(statusTriggerClass).toContain('shrink-0');
    expect(statusTriggerClass).toContain('md:size-6');

    for (const testId of [
      'task-priority-badge',
      'task-assignee-chip',
      'task-milestone-badge',
      'task-due-badge',
    ] as const) {
      const triggerClass = extractClassByTestId(listHtml, testId);
      expect(triggerClass).toContain('min-h-11');
      expect(triggerClass).toContain('md:min-h-6');
      expect(triggerClass).toContain('min-w-6');
      expect(triggerClass).not.toContain('md:min-h-5');
    }

    // List-variant assignee chip truncates long seat/email strings instead of overflowing the row.
    expect(extractClassByTestId(listHtml, 'task-assignee-chip')).toContain('sm:max-w-44');

    const readOnlyListAssigneeHtml = renderToStaticMarkup(
      wrap('vi', <InlineAssigneeEditor task={task} seats={[longEmailSeat]} canEdit={false} variant="list" />),
    );
    expect(extractClassByTestId(readOnlyListAssigneeHtml, 'task-assignee-chip')).toContain('max-w-44');
    expect(readOnlyListAssigneeHtml).toContain('class="truncate"');
  });
});
