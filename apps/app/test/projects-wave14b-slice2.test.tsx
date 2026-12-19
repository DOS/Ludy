// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Wave 14B Slice 2 (#6947): Display prefs, Display popover,
// active filter chips, collapsible Kanban columns, and live Display card metadata.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectSeat, ProjectTaskCard } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  DEFAULT_PROJECT_DISPLAY_PREFS,
  PROJECT_DISPLAY_PROPERTIES,
  getCollapsedBoardColumns,
  getProjectDisplayPrefs,
  isDefaultProjectDisplayPrefs,
  parseProjectDisplayPrefs,
  type ProjectDisplayPrefs,
} from '../src/lib/project-display-prefs.ts';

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

const { ProjectActiveFilterChips } = await import('../src/components/project-active-filters.tsx');
const { ProjectBoardView } = await import('../src/components/project-board.tsx');
const { ProjectDisplayPanel, ProjectDisplayPopover } = await import('../src/components/project-display-popover.tsx');

const qc = new QueryClient();

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const SEAT: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000010',
  title: 'Kỹ sư Frontend',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u1', displayName: 'Minh', email: 'minh@example.com' },
};

function sampleTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    title: 'Thiết kế bộ lọc Linear',
    description: null,
    status: 'todo',
    columnId: null,
    assigneePositionId: SEAT.id,
    due: '2026-12-20T10:00:00.000Z',
    startOn: null,
    tainted: false,
    checkedOut: false,
    commentCount: 0,
    checklist: [{ text: 'Bước 1', done: false }],
    priority: 'high',
    issueType: 'feature',
    milestoneId: '00000000-0000-4000-8000-000000000201',
    milestoneName: 'M3 Pilot',
    labels: [{ id: '00000000-0000-4000-8000-000000000301', name: 'UI', colorToken: 'label-blue' }],
    cycleId: null,
    storyPoints: null,
    taskKey: 'LUD-42',
    parentTaskId: null,
    subIssueCount: 2,
    subIssueDoneCount: 1,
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

const noopBoardProps = {
  slug: 'demo-org',
  projectId: '00000000-0000-4000-8000-000000000001',
  seats: [SEAT],
  canEdit: true,
  includeCancelled: false,
  creatingTask: false,
  githubEnabled: true,
  onMoveStatus: () => undefined,
  onCreateTask: () => undefined,
  onEditTask: () => undefined,
  onRemoveTask: () => undefined,
};

describe('Wave 14B Slice 2: Display preferences, Filter chips, and Collapsible Kanban (#6947)', () => {
  it('returns SSR-safe defaults and detects customized display preferences', () => {
    expect(getProjectDisplayPrefs()).toEqual(DEFAULT_PROJECT_DISPLAY_PREFS);
    expect(isDefaultProjectDisplayPrefs(DEFAULT_PROJECT_DISPLAY_PREFS)).toBe(true);
    expect(PROJECT_DISPLAY_PROPERTIES).toEqual([
      'id',
      'priority',
      'milestone',
      'labels',
      'dueDate',
      'assignee',
      'issueType',
      'subIssues',
      'github',
      'estimates',
      'dependencies',
      'customFields',
    ]);
    expect(getCollapsedBoardColumns('proj-1')).toEqual([]);

    const custom: ProjectDisplayPrefs = {
      ...DEFAULT_PROJECT_DISPLAY_PREFS,
      properties: { ...DEFAULT_PROJECT_DISPLAY_PREFS.properties, priority: false },
    };
    expect(isDefaultProjectDisplayPrefs(custom)).toBe(false);
    expect(isDefaultProjectDisplayPrefs({ ...DEFAULT_PROJECT_DISPLAY_PREFS, showEmptyCols: false })).toBe(false);
    expect(isDefaultProjectDisplayPrefs({ ...DEFAULT_PROJECT_DISPLAY_PREFS, showSubIssues: false })).toBe(false);
    expect(isDefaultProjectDisplayPrefs({ ...DEFAULT_PROJECT_DISPLAY_PREFS, density: 'compact' })).toBe(false);
    expect(parseProjectDisplayPrefs(JSON.stringify({ density: 'compact' })).density).toBe('compact');
    expect(parseProjectDisplayPrefs(JSON.stringify({ density: 'bogus' })).density).toBe('comfortable');
  });

  it('renders ProjectDisplayPopover trigger with localized label and active indicator when customized', () => {
    const actions = {
      setGroupBy: () => undefined,
      setSwimlaneBy: () => undefined,
      setShowEmptyCols: () => undefined,
      setShowSubIssues: () => undefined,
      setShowCompleted: () => undefined,
      toggleProperty: () => undefined,
      reset: () => undefined,
    };

    const defaultHtml = renderToStaticMarkup(
      wrap('vi', <ProjectDisplayPopover prefs={DEFAULT_PROJECT_DISPLAY_PREFS} actions={actions} />),
    );
    expect(defaultHtml).toContain('data-testid="project-display-button"');
    expect(defaultHtml).toContain(catalog('vi').projects.display.button);
    expect(defaultHtml).toContain('min-h-11');
    expect(defaultHtml).not.toContain('data-testid="project-display-active-dot"');

    const customizedHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectDisplayPopover
          prefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, showEmptyCols: false }}
          actions={actions}
        />,
      ),
    );
    expect(customizedHtml).toContain(catalog('en').projects.display.button);
    expect(customizedHtml).toContain('data-testid="project-display-active-dot"');
  });

  it('renders ZERO rows when no filter chip is active and renders dismissible chips when active', () => {
    const emptyHtml = renderToStaticMarkup(
      wrap('vi', <ProjectActiveFilterChips chips={[]} onAddFilter={() => undefined} onClearAll={() => undefined} />),
    );
    expect(emptyHtml).toBe('');

    const activeHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectActiveFilterChips
          chips={[
            { key: 'priority-high', label: 'Độ ưu tiên: Cao', onDismiss: () => undefined },
            { key: 'search', label: 'Tìm: Linear', onDismiss: () => undefined },
          ]}
          onAddFilter={() => undefined}
          onClearAll={() => undefined}
        />,
      ),
    );
    expect(activeHtml).toContain('data-testid="project-active-filters-strip"');
    expect(activeHtml).toContain('data-testid="active-filter-chip-priority-high"');
    expect(activeHtml).toContain('data-testid="active-filter-dismiss-priority-high"');
    expect(activeHtml).toContain('data-testid="active-filters-add-button"');
    expect(activeHtml).toContain('data-testid="project-filters-clear-all"');
    expect(activeHtml).toContain('min-h-11');
  });

  it('toggles individual card properties and sub-issues live on Board and List views', () => {
    const parent = sampleTask();
    const child = sampleTask({
      id: '00000000-0000-4000-8000-000000000102',
      title: 'Việc con chi tiết',
      parentTaskId: parent.id,
      subIssueCount: 0,
      subIssueDoneCount: 0,
      taskKey: 'LUD-43',
    });

    const fullBoardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="board"
          tasks={[parent, child]}
          displayPrefs={DEFAULT_PROJECT_DISPLAY_PREFS}
        />,
      ),
    );
    expect(fullBoardHtml).toContain('data-testid="task-github-key"');
    expect(fullBoardHtml).toContain('data-testid="task-priority-badge"');
    expect(fullBoardHtml).toContain('data-testid="task-milestone-badge"');
    expect(fullBoardHtml).toContain('data-testid="task-label-chip"');
    expect(fullBoardHtml).toContain('data-testid="task-due-badge"');
    expect(fullBoardHtml).toContain('data-testid="task-assignee-chip"');
    expect(fullBoardHtml).toContain('data-testid="task-sub-issues-badge"');
    expect(fullBoardHtml).toContain('Việc con chi tiết');
    expect(fullBoardHtml).toContain('data-testid="column-collapse-toggle-todo"');
    expect(fullBoardHtml).toContain('aria-expanded="true"');

    const minimalPrefs: ProjectDisplayPrefs = {
      groupBy: 'status',
      swimlaneBy: 'none',
      density: 'comfortable',
      showEmptyCols: true,
      showSubIssues: false,
      showCompleted: true,
      properties: {
        id: false,
        priority: false,
        milestone: false,
        labels: false,
        dueDate: false,
        assignee: false,
        issueType: false,
        subIssues: false,
        github: false,
        estimates: false,
        dependencies: false,
        customFields: false,
      },
    };
    const minimalBoardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="board"
          tasks={[parent, child]}
          displayPrefs={minimalPrefs}
        />,
      ),
    );
    expect(minimalBoardHtml).not.toContain('data-testid="task-github-key"');
    expect(minimalBoardHtml).not.toContain('data-testid="task-priority-badge"');
    expect(minimalBoardHtml).not.toContain('data-testid="task-milestone-badge"');
    expect(minimalBoardHtml).not.toContain('data-testid="task-label-chip"');
    expect(minimalBoardHtml).not.toContain('data-testid="task-due-badge"');
    expect(minimalBoardHtml).not.toContain('data-testid="task-assignee-chip"');
    expect(minimalBoardHtml).not.toContain('data-testid="task-sub-issues-badge"');
    expect(minimalBoardHtml).not.toContain('Việc con chi tiết');

    const minimalListHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="list"
          tasks={[parent, child]}
          displayPrefs={minimalPrefs}
        />,
      ),
    );
    expect(minimalListHtml).not.toContain('data-testid="task-github-key"');
    expect(minimalListHtml).not.toContain('data-testid="task-priority-badge"');
    expect(minimalListHtml).not.toContain('data-testid="task-due-badge"');
    expect(minimalListHtml).not.toContain('data-testid="task-assignee-chip"');
    expect(minimalListHtml).not.toContain('Việc con chi tiết');
  });

  it('hides empty columns when showEmptyCols is false and shows recovery empty state when all columns are empty', () => {
    const oneTaskBoardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="board"
          tasks={[sampleTask({ status: 'in_progress' })]}
          displayPrefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, showEmptyCols: false }}
        />,
      ),
    );
    expect(oneTaskBoardHtml).toContain('data-status="in_progress"');
    expect(oneTaskBoardHtml).not.toContain('data-status="todo"');
    expect(oneTaskBoardHtml).not.toContain('data-status="done"');

    const allEmptyBoardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="board"
          tasks={[]}
          displayPrefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, showEmptyCols: false }}
          onShowEmptyCols={() => undefined}
        />,
      ),
    );
    expect(allEmptyBoardHtml).toContain('data-testid="project-board-all-columns-empty"');
    expect(allEmptyBoardHtml).toContain('data-testid="board-show-empty-cols-btn"');
    expect(allEmptyBoardHtml).toContain(catalog('vi').projects.board.showEmptyColsBtn);
  });

  it('renders Display density toggle and applies compact desktop density while keeping 44px mobile targets (#10253)', () => {
    const actions = {
      setGroupBy: () => undefined,
      setSwimlaneBy: () => undefined,
      setDensity: () => undefined,
      setShowEmptyCols: () => undefined,
      setShowSubIssues: () => undefined,
      setShowCompleted: () => undefined,
      toggleProperty: () => undefined,
      reset: () => undefined,
    };

    const panelViHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectDisplayPanel
          prefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, density: 'compact' }}
          actions={actions}
          view="board"
        />,
      ),
    );
    expect(panelViHtml).toContain('data-testid="display-density-group"');
    expect(panelViHtml).toContain('data-testid="display-density-comfortable"');
    expect(panelViHtml).toContain('data-testid="display-density-compact"');
    expect(panelViHtml).toContain(catalog('vi').projects.display.density);
    expect(panelViHtml).toContain(catalog('vi').projects.display.densityOptions.compact);
    expect(panelViHtml).toContain('min-h-11');

    const compactBoardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          {...noopBoardProps}
          view="board"
          tasks={[sampleTask()]}
          displayPrefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, density: 'compact' }}
        />,
      ),
    );
    expect(compactBoardHtml).toContain('data-density="compact"');
    expect(compactBoardHtml).toContain('md:p-2');

    const compactListHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectBoardView
          {...noopBoardProps}
          view="list"
          tasks={[sampleTask()]}
          displayPrefs={{ ...DEFAULT_PROJECT_DISPLAY_PREFS, density: 'compact' }}
        />,
      ),
    );
    expect(compactListHtml).toContain('project-list-row');
    expect(compactListHtml).toContain('data-density="compact"');
    expect(compactListHtml).toContain('min-h-11');
    expect(compactListHtml).toContain('md:min-h-9');
  });
});
