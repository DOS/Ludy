// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Wave 16B Slice 2 (#7976): Extended Display popover, flexible Board & List
// grouping, collapsible Swimlanes, unified Ordering, Show completed/cancelled, and 12 property pills.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  ProjectCustomField,
  ProjectMilestone,
  ProjectSeat,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  DEFAULT_PROJECT_DISPLAY_PREFS,
  PROJECT_DISPLAY_PROPERTIES,
  getCollapsedBoardSwimlanes,
  getCollapsedListGroups,
  hasNonDefaultDisplayPrefs,
  isDefaultProjectDisplayPrefs,
  parseProjectDisplayPrefs,
  type ProjectDisplayPrefs,
  type ProjectDisplayPrefsActions,
} from '../src/lib/project-display-prefs.ts';
import {
  buildBoardSwimlanes,
  filterVisibleProjectTasks,
  groupTasksByField,
  type TaskGroupingContext,
} from '../src/lib/project-board-grouping.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => vi.fn(),
    useLocation: () => ({ pathname: '/o/demo-org/projects/00000000-0000-4000-8000-000000000001', searchStr: '' }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) =>
      createElement('a', { href: to ?? '#', ...rest }, children),
  };
});

const { ProjectBoardView } = await import('../src/components/project-board.tsx');
const { ProjectDisplayPanel, ProjectDisplayPopover } = await import('../src/components/project-display-popover.tsx');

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

const SEAT_ZARA: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000011',
  title: 'Zara Dev',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u-zara', displayName: 'Zara', email: 'zara@example.com' },
};

const SEAT_AN: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000012',
  title: 'An PM',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u-an', displayName: 'An', email: 'an@example.com' },
};

const SEAT_ARCHIVED: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000013',
  title: 'Old Intern',
  status: 'archived',
  onProject: true,
  holder: null,
};

// Reversed alphabetical names vs targetOn dates to prove date-based sorting.
const MILESTONE_LATER: ProjectMilestone = {
  id: '00000000-0000-4000-8000-000000000202',
  projectId: PROJECT_ID,
  name: 'Alpha Launch',
  description: null,
  status: 'open',
  targetOn: '2026-12-30',
  sortKey: 'a1',
  taskCount: 1,
  doneTaskCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const MILESTONE_EARLIER: ProjectMilestone = {
  id: '00000000-0000-4000-8000-000000000201',
  projectId: PROJECT_ID,
  name: 'Zebra Pilot',
  description: null,
  status: 'open',
  targetOn: '2026-12-15',
  sortKey: 'a2',
  taskCount: 1,
  doneTaskCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const CUSTOM_FIELD: ProjectCustomField = {
  id: '00000000-0000-4000-8000-000000000401',
  projectId: PROJECT_ID,
  key: 'budget',
  name: 'Ngân sách',
  fieldType: 'text',
  options: null,
  showOnCard: true,
  showInPortal: false,
  position: 0,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function makeTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    title: 'Xây dựng nhóm bảng công việc',
    description: null,
    status: 'todo',
    columnId: null,
    assigneePositionId: SEAT_AN.id,
    due: '2026-12-20T10:00:00.000Z',
    startOn: null,
    tainted: false,
    checkedOut: false,
    commentCount: 0,
    checklist: [{ text: 'Bước 1', done: false }],
    priority: 'high',
    issueType: 'feature',
    milestoneId: MILESTONE_EARLIER.id,
    milestoneName: MILESTONE_EARLIER.name,
    labels: [{ id: '00000000-0000-4000-8000-000000000301', name: 'UI', colorToken: 'label-blue' }],
    cycleId: null,
    storyPoints: 5,
    taskKey: 'LUD-88',
    parentTaskId: null,
    subIssueCount: 2,
    subIssueDoneCount: 1,
    attachmentCount: 0,
    openBlockerCount: 1,
    blockingCount: 1,
    recurrence: null,
    githubLinkCount: 2,
    githubBranchName: 'feat/lud-88-grouping',
    githubLatestCommitSha: 'abcdef1234567890',
    customFields: [
      {
        fieldId: CUSTOM_FIELD.id,
        key: CUSTOM_FIELD.key,
        name: CUSTOM_FIELD.name,
        fieldType: 'text',
        showOnCard: true,
        showInPortal: false,
        textValue: '1,500,000 VND',
        numericValue: null,
        currencyCode: null,
        dateValue: null,
        boolValue: null,
        optionKeys: null,
      },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    addedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeGroupingContext(overrides: Partial<TaskGroupingContext> = {}): TaskGroupingContext {
  return {
    seats: [SEAT_ZARA, SEAT_AN, SEAT_ARCHIVED],
    milestones: [MILESTONE_LATER, MILESTONE_EARLIER],
    includeCancelled: false,
    showEmptyCols: true,
    showCompleted: true,
    labels: {
      status: {
        todo: 'To do',
        in_progress: 'In progress',
        waiting: 'Waiting',
        in_review: 'In review',
        done: 'Done',
        cancelled: 'Cancelled',
      },
      priority: {
        none: 'No priority',
        low: 'Low',
        medium: 'Medium',
        high: 'High',
        urgent: 'Urgent',
      },
      issueType: {
        task: 'Task',
        bug: 'Bug',
        feature: 'Feature',
        improvement: 'Improvement',
      },
      unassigned: 'Unassigned',
      noMilestone: 'No milestone',
      allTasks: 'All tasks',
    },
    ...overrides,
  };
}

const noopActions: ProjectDisplayPrefsActions = {
  setGroupBy: () => undefined,
  setSwimlaneBy: () => undefined,
  setShowEmptyCols: () => undefined,
  setShowSubIssues: () => undefined,
  setShowCompleted: () => undefined,
  toggleProperty: () => undefined,
  reset: () => undefined,
};

const noopBoardProps = {
  slug: 'demo-org',
  projectId: PROJECT_ID,
  seats: [SEAT_AN, SEAT_ZARA],
  milestones: [MILESTONE_EARLIER, MILESTONE_LATER],
  customFields: [CUSTOM_FIELD],
  canEdit: true,
  includeCancelled: false,
  creatingTask: false,
  pointsEnabled: true,
  githubEnabled: true,
  onSetTaskPoints: () => undefined,
  onMoveStatus: () => undefined,
  onCreateTask: () => undefined,
  onEditTask: () => undefined,
  onRemoveTask: () => undefined,
};

describe('Wave 16B Slice 2: Display prefs backward compatibility & non-default detection (#7976)', () => {
  it('parses legacy 6-property JSON with safe defaults for all new fields', () => {
    const legacyJson = JSON.stringify({
      showEmptyCols: false,
      showSubIssues: true,
      properties: {
        id: true,
        priority: false,
        milestone: true,
        labels: true,
        dueDate: false,
        assignee: true,
      },
    });
    const parsed = parseProjectDisplayPrefs(legacyJson);
    expect(parsed.groupBy).toBe('status');
    expect(parsed.swimlaneBy).toBe('none');
    expect(parsed.showEmptyCols).toBe(false);
    expect(parsed.showSubIssues).toBe(true);
    expect(parsed.showCompleted).toBe(true);
    expect(parsed.properties.priority).toBe(false);
    expect(parsed.properties.dueDate).toBe(false);
    expect(parsed.properties.issueType).toBe(true);
    expect(parsed.properties.subIssues).toBe(true);
    expect(parsed.properties.github).toBe(true);
    expect(parsed.properties.estimates).toBe(true);
    expect(parsed.properties.dependencies).toBe(true);
    expect(parsed.properties.customFields).toBe(true);
  });

  it('rejects invalid/duplicate groupBy & swimlaneBy values and detects all non-default display prefs', () => {
    const invalidJson = JSON.stringify({ groupBy: 'invalid', swimlaneBy: 'bogus', showCompleted: false });
    const parsed = parseProjectDisplayPrefs(invalidJson);
    expect(parsed.groupBy).toBe('status');
    expect(parsed.swimlaneBy).toBe('none');
    expect(parsed.showCompleted).toBe(false);

    const dupAxisJson = JSON.stringify({ groupBy: 'priority', swimlaneBy: 'priority' });
    const dupParsed = parseProjectDisplayPrefs(dupAxisJson);
    expect(dupParsed.groupBy).toBe('priority');
    expect(dupParsed.swimlaneBy).toBe('none');

    expect(hasNonDefaultDisplayPrefs(DEFAULT_PROJECT_DISPLAY_PREFS)).toBe(false);
    expect(isDefaultProjectDisplayPrefs(DEFAULT_PROJECT_DISPLAY_PREFS)).toBe(true);
    expect(hasNonDefaultDisplayPrefs({ ...DEFAULT_PROJECT_DISPLAY_PREFS, groupBy: 'priority' })).toBe(true);
    expect(hasNonDefaultDisplayPrefs({ ...DEFAULT_PROJECT_DISPLAY_PREFS, swimlaneBy: 'assignee' })).toBe(true);
    expect(hasNonDefaultDisplayPrefs({ ...DEFAULT_PROJECT_DISPLAY_PREFS, showCompleted: false })).toBe(true);
    expect(
      hasNonDefaultDisplayPrefs({
        ...DEFAULT_PROJECT_DISPLAY_PREFS,
        properties: { ...DEFAULT_PROJECT_DISPLAY_PREFS.properties, customFields: false },
      }),
    ).toBe(true);
    expect(getCollapsedBoardSwimlanes('proj-1')).toEqual([]);
    expect(getCollapsedListGroups('proj-1')).toEqual([]);
  });
});

describe('Wave 16B Slice 2: Pure grouping & swimlane engine (#7976)', () => {
  const tUrgent = makeTask({
    id: '00000000-0000-4000-8000-000000000111',
    status: 'todo',
    priority: 'urgent',
    issueType: 'bug',
    assigneePositionId: SEAT_ZARA.id,
    milestoneId: MILESTONE_LATER.id,
    milestoneName: MILESTONE_LATER.name,
  });
  const tLowDone = makeTask({
    id: '00000000-0000-4000-8000-000000000112',
    status: 'done',
    priority: 'low',
    issueType: 'improvement',
    assigneePositionId: null,
    milestoneId: null,
    milestoneName: null,
  });
  const tMedium = makeTask({
    id: '00000000-0000-4000-8000-000000000113',
    status: 'in_progress',
    priority: 'medium',
    issueType: 'task',
    assigneePositionId: SEAT_AN.id,
    milestoneId: MILESTONE_EARLIER.id,
    milestoneName: MILESTONE_EARLIER.name,
  });

  it('filters completed and cancelled tasks', () => {
    const visible = filterVisibleProjectTasks([tUrgent, tLowDone, tMedium], { showCompleted: false });
    expect(visible.map((t) => t.id)).toEqual([tUrgent.id, tMedium.id]);
    const all = filterVisibleProjectTasks([tUrgent, tLowDone, tMedium], { showCompleted: true });
    expect(all.length).toBe(3);
  });

  it('groups by priority in deterministic urgent -> high -> medium -> low -> none order and respects showEmptyCols', () => {
    const groups = groupTasksByField([tLowDone, tUrgent, tMedium], 'priority', makeGroupingContext());
    expect(groups.map((g) => g.key)).toEqual(['urgent', 'high', 'medium', 'low', 'none']);
    expect(groups[0]?.tasks.map((t) => t.id)).toEqual([tUrgent.id]);
    expect(groups[0]?.seedPatch).toEqual({ priority: 'urgent' });

    const nonEmpty = groupTasksByField(
      [tLowDone, tUrgent, tMedium],
      'priority',
      makeGroupingContext({ showEmptyCols: false }),
    );
    expect(nonEmpty.map((g) => g.key)).toEqual(['urgent', 'medium', 'low']);
  });

  it('groups by assignee alphabetically (archived read-only, unassigned last) and by milestone targetOn (archived preserved, no_milestone last)', () => {
    const archivedSeatTask = makeTask({
      id: '00000000-0000-4000-8000-000000000114',
      assigneePositionId: SEAT_ARCHIVED.id,
      milestoneId: '00000000-0000-4000-8000-000000000299',
      milestoneName: 'Archived M0',
    });

    const byAssignee = groupTasksByField([tUrgent, tLowDone, tMedium, archivedSeatTask], 'assignee', makeGroupingContext());
    expect(byAssignee.map((g) => g.key)).toEqual([SEAT_AN.id, SEAT_ARCHIVED.id, SEAT_ZARA.id, 'unassigned']);
    expect(byAssignee[1]?.readOnly).toBe(true);
    expect(byAssignee[1]?.seedPatch).toEqual({});
    expect(byAssignee[3]?.tasks.map((t) => t.id)).toEqual([tLowDone.id]);
    expect(byAssignee[3]?.seedPatch).toEqual({ assigneePositionId: null });

    const byMilestone = groupTasksByField([tUrgent, tLowDone, tMedium, archivedSeatTask], 'milestone', makeGroupingContext());
    expect(byMilestone.map((g) => g.key)).toEqual([
      MILESTONE_EARLIER.id,
      MILESTONE_LATER.id,
      '00000000-0000-4000-8000-000000000299',
      'no_milestone',
    ]);
    expect(byMilestone[2]?.readOnly).toBe(true);
    expect(byMilestone[2]?.label).toBe('Archived M0');
    expect(byMilestone[3]?.tasks.map((t) => t.id)).toEqual([tLowDone.id]);
    expect(byMilestone[3]?.seedPatch).toEqual({ milestoneId: null });
  });

  it('groups by issueType, status, none, and builds swimlanes', () => {
    const byType = groupTasksByField([tUrgent, tLowDone, tMedium], 'issueType', makeGroupingContext());
    expect(byType.map((g) => g.key)).toEqual(['task', 'bug', 'feature', 'improvement']);

    const byStatus = groupTasksByField(
      [tUrgent, tLowDone, tMedium],
      'status',
      makeGroupingContext({ showCompleted: false, includeCancelled: true }),
    );
    expect(byStatus.map((g) => g.key)).toEqual(['todo', 'in_progress', 'waiting', 'in_review', 'cancelled']);

    const flat = groupTasksByField([tUrgent, tMedium], 'none', makeGroupingContext());
    expect(flat.length).toBe(1);
    expect(flat[0]?.tasks.length).toBe(2);

    expect(buildBoardSwimlanes([tUrgent, tMedium], 'none', makeGroupingContext())).toEqual([]);
    const lanes = buildBoardSwimlanes(
      [tUrgent, tLowDone, tMedium],
      'priority',
      makeGroupingContext({ showEmptyCols: false }),
    );
    expect(lanes.map((l) => l.key)).toEqual(['urgent', 'medium', 'low']);
  });
});

describe('Wave 16B Slice 2: ProjectDisplayPanel, ProjectDisplayPopover, and Board/List rendering (#7976)', () => {
  it('renders all grouping, swimlane, ordering, visibility toggles, and 12 property pills in ProjectDisplayPanel', () => {
    const sortOptions = [
      { value: '', label: 'Mặc định' },
      { value: 'priority:desc', label: 'Ưu tiên cao nhất' },
    ];
    const boardPanelHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectDisplayPanel
          view="board"
          prefs={DEFAULT_PROJECT_DISPLAY_PREFS}
          actions={noopActions}
          sortValue=""
          sortOptions={sortOptions}
          onSortChange={() => undefined}
          includeCancelled={false}
          onIncludeCancelledChange={() => undefined}
        />,
      ),
    );
    expect(boardPanelHtml).toContain('data-testid="project-display-reset"');
    expect(boardPanelHtml).toContain('data-testid="display-group-by"');
    expect(boardPanelHtml).toContain('data-testid="display-swimlane-by"');
    expect(boardPanelHtml).toContain('data-testid="display-sort-by"');
    expect(boardPanelHtml).not.toContain('data-testid="task-filter-sort"');
    expect(boardPanelHtml).toContain('data-testid="display-toggle-empty-cols"');
    expect(boardPanelHtml).toContain('data-testid="display-toggle-sub-issues"');
    expect(boardPanelHtml).toContain('data-testid="display-toggle-completed"');
    expect(boardPanelHtml).toContain('data-testid="display-toggle-cancelled"');
    for (const prop of PROJECT_DISPLAY_PROPERTIES) {
      expect(boardPanelHtml).toContain(`data-testid="display-prop-${prop}"`);
    }

    // List view hides swimlanes; Timeline view hides unsupported Board/List controls.
    const listPanelHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectDisplayPanel
          view="list"
          prefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, groupBy: 'priority' }}
          actions={noopActions}
        />,
      ),
    );
    expect(listPanelHtml).toContain('data-testid="display-group-by"');
    expect(listPanelHtml).not.toContain('data-testid="display-swimlane-by"');

    const timelinePanelHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectDisplayPanel
          view="timeline"
          prefs={DEFAULT_PROJECT_DISPLAY_PREFS}
          actions={noopActions}
          includeCancelled={false}
          onIncludeCancelledChange={() => undefined}
        />,
      ),
    );
    expect(timelinePanelHtml).not.toContain('data-testid="display-group-by"');
    expect(timelinePanelHtml).toContain('data-testid="display-toggle-cancelled"');
    expect(timelinePanelHtml).toContain('data-testid="display-prop-assignee"');

    // Trigger shows active dot when sort or includeCancelled is customized.
    const triggerHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectDisplayPopover
          view="board"
          prefs={DEFAULT_PROJECT_DISPLAY_PREFS}
          actions={noopActions}
          sortValue="priority:desc"
          sortOptions={sortOptions}
          onSortChange={() => undefined}
        />,
      ),
    );
    expect(triggerHtml).toContain('data-testid="project-display-button"');
    expect(triggerHtml).toContain('data-testid="project-display-active-dot"');
  });

  it('toggles all 6 new card/row properties live on Board and List views', () => {
    const richTask = makeTask();
    const fullBoard = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="board"
          tasks={[richTask]}
          displayPrefs={DEFAULT_PROJECT_DISPLAY_PREFS}
        />,
      ),
    );
    expect(fullBoard).toContain('data-testid="task-issue-type-badge"');
    expect(fullBoard).toContain('data-testid="task-sub-issues-badge"');
    expect(fullBoard).toContain('data-testid="task-github-link-count"');
    expect(fullBoard).toContain('data-testid="task-points-trigger"');
    expect(fullBoard).toContain('data-testid="task-blocked-by-badge"');
    expect(fullBoard).toContain('data-testid="task-blocking-badge"');
    expect(fullBoard).toContain('1,500,000 VND');

    const hideNewSixPrefs: ProjectDisplayPrefs = {
      ...DEFAULT_PROJECT_DISPLAY_PREFS,
      properties: {
        ...DEFAULT_PROJECT_DISPLAY_PREFS.properties,
        issueType: false,
        subIssues: false,
        github: false,
        estimates: false,
        dependencies: false,
        customFields: false,
      },
    };
    const hiddenBoard = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="board"
          tasks={[richTask]}
          displayPrefs={hideNewSixPrefs}
        />,
      ),
    );
    expect(hiddenBoard).not.toContain('data-testid="task-issue-type-badge"');
    expect(hiddenBoard).not.toContain('data-testid="task-sub-issues-badge"');
    expect(hiddenBoard).not.toContain('data-testid="task-github-link-count"');
    expect(hiddenBoard).not.toContain('data-testid="card-copy-branch-btn"');
    expect(hiddenBoard).not.toContain('data-testid="task-points-trigger"');
    expect(hiddenBoard).not.toContain('data-testid="task-blocked-by-badge"');
    expect(hiddenBoard).not.toContain('data-testid="task-blocking-badge"');
    expect(hiddenBoard).not.toContain('1,500,000 VND');

    const hiddenList = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="list"
          tasks={[richTask]}
          displayPrefs={hideNewSixPrefs}
        />,
      ),
    );
    expect(hiddenList).not.toContain('data-testid="list-custom-fields-header"');
    expect(hiddenList).not.toContain('data-testid="task-issue-type-badge"');
    expect(hiddenList).not.toContain('data-testid="task-blocked-by-badge"');
    expect(hiddenList).not.toContain('data-testid="task-github-link-count"');
    expect(hiddenList).not.toContain('data-testid="task-points-trigger"');
  });

  it('renders non-status Board columns, collapsible Swimlanes, collapsible Grouped List, and Show completed filter', () => {
    const taskTodo = makeTask({ id: '00000000-0000-4000-8000-000000000121', status: 'todo', priority: 'urgent' });
    const taskDone = makeTask({
      id: '00000000-0000-4000-8000-000000000122',
      title: 'Việc đã hoàn tất',
      status: 'done',
      priority: 'low',
    });

    const priorityBoardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="board"
          tasks={[taskTodo, taskDone]}
          displayPrefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, groupBy: 'priority' }}
        />,
      ),
    );
    expect(priorityBoardHtml).toContain('data-testid="project-column"');
    expect(priorityBoardHtml).toContain('data-group-key="urgent"');
    expect(priorityBoardHtml).toContain('data-group-key="high"');
    expect(priorityBoardHtml).toContain('data-testid="quick-add-urgent"');

    const swimlaneBoardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="board"
          tasks={[taskTodo, taskDone]}
          displayPrefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, swimlaneBy: 'priority', showEmptyCols: false }}
        />,
      ),
    );
    expect(swimlaneBoardHtml).toContain('data-testid="board-swimlane-urgent"');
    expect(swimlaneBoardHtml).toContain('data-testid="board-swimlane-toggle-urgent"');
    expect(swimlaneBoardHtml).toContain('data-testid="board-swimlane-low"');

    const groupedListHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="list"
          tasks={[taskTodo, taskDone]}
          displayPrefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, groupBy: 'status' }}
        />,
      ),
    );
    expect(groupedListHtml).toContain('data-testid="list-custom-fields-header"');
    expect(groupedListHtml).toContain('data-testid="list-group-todo"');
    expect(groupedListHtml).toContain('data-testid="list-group-toggle-todo"');
    expect(groupedListHtml).toContain('data-testid="list-group-quick-add-todo"');
    expect(groupedListHtml).toContain('data-testid="project-list-row"');

    const hideCompletedListHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="list"
          tasks={[taskTodo, taskDone]}
          displayPrefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, groupBy: 'none', showCompleted: false }}
        />,
      ),
    );
    expect(hideCompletedListHtml).not.toContain('Việc đã hoàn tất');
    expect(hideCompletedListHtml).not.toContain('data-testid="list-group-todo"');
    expect(hideCompletedListHtml).toContain('data-testid="project-list-row"');
  });
});
