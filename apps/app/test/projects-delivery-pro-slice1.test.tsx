// SPDX-License-Identifier: AGPL-3.0-only
// UI and SSR unit checks for Wave 12 Slice 1 (#6486, ADR-0065): Project Saved Views & Atomic Bulk Actions.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectBoard,
  ProjectColumn,
  ProjectLabel,
  ProjectMilestone,
  ProjectSavedView,
  ProjectSeat,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectSavedViewState } from '../src/components/project-saved-views-bar.tsx';
import { catalog } from '../src/i18n/runtime.ts';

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

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v,
    time: (v: string) => v.slice(11, 16),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `${v} VND`,
    aiAmount: (v: string) => v,
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; 'data-testid'?: string; className?: string }) =>
      createElement('a', { href: to, 'data-testid': rest['data-testid'], className: rest.className }, children),
  };
});

const { ProjectBoardView } = await import('../src/components/project-board.tsx');
const {
  ProjectSavedViewsBar,
  normalizeProjectSavedViewFilters,
  resolveSavedViewIssueTypes,
  resolveSavedViewPriorities,
  sameProjectSavedViewFilters,
  sameProjectSavedViewState,
} = await import('../src/components/project-saved-views-bar.tsx');
const {
  INITIAL_BULK_DRAFT,
  ProjectBulkActionBar,
  buildBulkUpdatePayload,
} = await import('../src/components/project-bulk-action-bar.tsx');
const {
  ProjectDetailView,
  buildProjectBoardInput,
  buildProjectSavedViewFilters,
} = await import('../src/routes/projects.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const LABEL_A: ProjectLabel = {
  id: '30000000-0000-4000-8000-000000000001',
  projectId: PROJECT_ID,
  name: 'Frontend',
  colorToken: 'label-blue',
  description: null,
  createdAt: '2026-11-10T00:00:00.000Z',
  taskCount: 1,
};
const LABEL_B: ProjectLabel = {
  id: '30000000-0000-4000-8000-000000000002',
  projectId: PROJECT_ID,
  name: 'Backend',
  colorToken: 'label-green',
  description: null,
  createdAt: '2026-11-10T00:00:00.000Z',
  taskCount: 1,
};
const MILESTONE: ProjectMilestone = {
  id: '40000000-0000-4000-8000-000000000001',
  projectId: PROJECT_ID,
  name: 'Launch',
  description: null,
  targetOn: '2026-12-30',
  status: 'open',
  sortKey: 'a0',
  taskCount: 2,
  doneTaskCount: 0,
  createdAt: '2026-11-10T00:00:00.000Z',
  updatedAt: '2026-11-10T00:00:00.000Z',
};
const SEAT: ProjectSeat = {
  id: '20000000-0000-4000-8000-000000000001',
  title: 'Tech Lead',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u1', displayName: 'Minh', email: 'minh@example.com' },
};
const COLUMNS: ProjectColumn[] = [
  {
    id: '50000000-0000-4000-8000-000000000001',
    projectId: PROJECT_ID,
    name: 'Todo',
    taskStatus: 'todo',
    color: 'neutral',
    wipLimit: null,
    sortKey: 'a0',
    createdAt: '2026-11-10T00:00:00.000Z',
    updatedAt: '2026-11-10T00:00:00.000Z',
  },
  {
    id: '50000000-0000-4000-8000-000000000002',
    projectId: PROJECT_ID,
    name: 'In Progress',
    taskStatus: 'in_progress',
    color: 'primary',
    wipLimit: null,
    sortKey: 'a1',
    createdAt: '2026-11-10T00:00:00.000Z',
    updatedAt: '2026-11-10T00:00:00.000Z',
  },
];

const makeCard = (over: Partial<ProjectTaskCard>): ProjectTaskCard => ({
  id: '10000000-0000-4000-8000-000000000001',
  title: 'Ship Delivery Pro',
  description: null,
  status: 'todo',
  columnId: COLUMNS[0]!.id,
  assigneePositionId: null,
  startOn: null,
  due: null,
  checklist: [],
  commentCount: 0,
  revision: 1,
  tainted: false,
  checkedOut: false,
  createdAt: '2026-11-10T00:00:00.000Z',
  addedAt: '2026-11-10T00:00:00.000Z',
  cycleId: null,
  storyPoints: 5,
  estimatedMinutes: null,
  openBlockerCount: 0,
  blockingCount: 0,
  recurrence: null,
  recurrenceCount: 0,
  priority: 'high',
  issueType: 'feature',
  milestoneId: null,
  milestoneName: null,
  labels: [LABEL_A],
  taskKey: null,
  githubLinkCount: 0,
  parentTaskId: null,
  subIssueCount: 0,
  subIssueDoneCount: 0,
  attachmentCount: 0,
  ...over,
});

describe('Projects Delivery Pro Slice 1 (#6486)', () => {
  it('supports multi-label filters and priority/story_points sorting in buildProjectBoardInput', () => {
    const input = buildProjectBoardInput({
      projectId: PROJECT_ID,
      positionId: '',
      includeCancelled: false,
      cycleFilter: { mode: 'all' },
      priorityFilter: 'urgent',
      issueTypeFilter: 'bug',
      labelFilters: [LABEL_A.id, LABEL_B.id, LABEL_A.id],
      milestoneFilter: MILESTONE.id,
      filters: { v: 1, all: [] },
      sort: { field: 'priority', dir: 'desc' },
    });
    expect(input).toEqual({
      projectId: PROJECT_ID,
      priority: ['urgent'],
      issueType: ['bug'],
      labelIds: [LABEL_A.id, LABEL_B.id],
      milestoneId: MILESTONE.id,
      sort: { field: 'priority', dir: 'desc' },
    });
  });

  it('compares and normalizes project saved view state cleanly', () => {
    const a: ProjectSavedViewState = {
      viewMode: 'board',
      filters: normalizeProjectSavedViewFilters({
        labelIds: [LABEL_B.id, LABEL_A.id],
        bar: { v: 1, all: [{ field: 'status', op: 'is', value: 'in_progress' }] },
      }),
      sort: { field: 'story_points', dir: 'desc' },
    };
    const b: ProjectSavedViewState = {
      viewMode: 'board',
      filters: {
        labelIds: [LABEL_A.id, LABEL_B.id, LABEL_A.id],
        bar: { v: 1, all: [{ field: 'status', op: 'in', value: ['in_progress'] }] },
      },
      sort: { field: 'story_points', dir: 'desc' },
    };
    expect(sameProjectSavedViewState(a, b)).toBe(true);
    expect(sameProjectSavedViewState(a, { ...b, viewMode: 'list' })).toBe(false);
  });

  it('preserves multi-value priorities and issueTypes across buildProjectBoardInput, saved views, and legacy single-value views (#6508)', () => {
    const multiBoardInput = buildProjectBoardInput({
      projectId: PROJECT_ID,
      positionId: '',
      includeCancelled: false,
      cycleFilter: { mode: 'all' },
      priorityFilters: ['urgent', 'high', 'urgent'],
      issueTypeFilters: ['bug', 'feature', 'bug'],
      labelFilters: [LABEL_A.id],
      milestoneFilter: '',
      filters: { v: 1, all: [] },
      sort: null,
    });
    expect(multiBoardInput).toEqual({
      projectId: PROJECT_ID,
      priority: ['urgent', 'high'],
      issueType: ['bug', 'feature'],
      labelIds: [LABEL_A.id],
    });

    const multiSaved = buildProjectSavedViewFilters({
      priorityFilters: ['urgent', 'high', 'urgent'],
      issueTypeFilters: ['bug', 'feature', 'bug'],
      labelFilters: [LABEL_A.id],
      milestoneFilter: '',
      cycleFilter: { mode: 'all' },
      positionId: '',
      includeCancelled: false,
      filters: { v: 1, all: [] },
    });
    expect(multiSaved).toEqual({
      priorities: ['urgent', 'high'],
      issueTypes: ['bug', 'feature'],
      labelIds: [LABEL_A.id],
    });

    const singleSaved = buildProjectSavedViewFilters({
      priorityFilters: ['high'],
      issueTypeFilters: ['bug'],
      labelFilters: [],
      milestoneFilter: '',
      cycleFilter: { mode: 'all' },
      positionId: '',
      includeCancelled: false,
      filters: { v: 1, all: [] },
    });
    expect(singleSaved).toEqual({
      priority: 'high',
      issueType: 'bug',
    });

    expect(resolveSavedViewPriorities({ priorities: ['urgent', 'high'] })).toEqual(['urgent', 'high']);
    expect(resolveSavedViewIssueTypes({ issueTypes: ['bug', 'feature'] })).toEqual(['bug', 'feature']);
    expect(resolveSavedViewPriorities({ priority: 'urgent', priorities: ['high', 'urgent'] })).toEqual([
      'high',
      'urgent',
    ]);
    expect(resolveSavedViewIssueTypes({ issueType: 'bug' })).toEqual(['bug']);

    expect(
      normalizeProjectSavedViewFilters({
        priority: 'urgent',
        priorities: ['high', 'urgent'],
        issueType: 'bug',
        issueTypes: ['feature', 'bug'],
      }),
    ).toEqual({
      priorities: ['high', 'urgent'],
      issueTypes: ['bug', 'feature'],
    });

    expect(sameProjectSavedViewFilters({ priority: 'urgent' }, { priorities: ['urgent'] })).toBe(true);
    expect(sameProjectSavedViewFilters({ issueType: 'bug' }, { issueTypes: ['bug'] })).toBe(true);
    expect(
      sameProjectSavedViewFilters(
        { priorities: ['urgent', 'high'], issueTypes: ['bug', 'feature'] },
        { priorities: ['high', 'urgent'], issueTypes: ['feature', 'bug'] },
      ),
    ).toBe(true);
    expect(
      sameProjectSavedViewFilters(
        { priorities: ['urgent', 'high'] },
        { priority: 'urgent' },
      ),
    ).toBe(false);

    const restoredFilters = buildProjectSavedViewFilters({
      priorityFilters: resolveSavedViewPriorities({ priorities: ['urgent', 'high'] }),
      issueTypeFilters: resolveSavedViewIssueTypes({ issueTypes: ['bug', 'feature'] }),
      labelFilters: [],
      milestoneFilter: '',
      cycleFilter: { mode: 'all' },
      positionId: '',
      includeCancelled: false,
      filters: { v: 1, all: [] },
    });
    expect(
      sameProjectSavedViewState(
        {
          viewMode: 'board',
          filters: { priorities: ['urgent', 'high'], issueTypes: ['bug', 'feature'] },
          sort: null,
        },
        {
          viewMode: 'board',
          filters: restoredFilters,
          sort: null,
        },
      ),
    ).toBe(true);
  });

  it('renders multi-select Priority and Issue Type toolbar popover buttons with >= 44px mobile touch targets (#6508)', () => {
    const board: ProjectBoard = {
      project: {
        id: PROJECT_ID,
        name: 'Delivery Pro',
        description: null,
        ownerUserId: null,
        ownerName: null,
        status: 'active',
        visibility: 'org',
        cyclesEnabled: false,
        cycleDurationWeeks: 2,
        pointsEnabled: false,
        canManage: true,
        canWrite: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      members: [],
      seats: [SEAT],
      isTeamOrg: true,
      viewerHasSeat: true,
      columns: COLUMNS,
      labels: [LABEL_A, LABEL_B],
      milestones: [MILESTONE],
      tasks: [makeCard({})],
      totalVisible: 1,
      hiddenByEntityCount: 0,
      truncated: false,
    };
    queryClientState.current.setQueryData(['projects', 'board', { projectId: PROJECT_ID }], board);

    const viHtml = renderToStaticMarkup(wrap('vi', <ProjectDetailView initialView="board" />));
    expect(viHtml).toContain('data-testid="project-priority-filter"');
    expect(viHtml).toContain('data-testid="project-issue-type-filter"');
    expect(viHtml).toContain(catalog('vi').projects.softwareMeta.filters.priorityAll);
    expect(viHtml).toContain(catalog('vi').projects.softwareMeta.filters.issueTypeAll);
    expect(viHtml).not.toMatch(/(?:^|\s)id="project-priority-filter"/);
    expect(viHtml).not.toMatch(/(?:^|\s)id="project-issue-type-filter"/);
    expect(viHtml).toContain('min-h-11');

    const enHtml = renderToStaticMarkup(wrap('en', <ProjectDetailView initialView="board" />));
    expect(enHtml).toContain(catalog('en').projects.softwareMeta.filters.priorityAll);
    expect(enHtml).toContain(catalog('en').projects.softwareMeta.filters.issueTypeAll);
  });

  it('renders ProjectSavedViewsBar with own + shared views cleanly', () => {
    const views: ProjectSavedView[] = [
      {
        id: 'v1',
        projectId: PROJECT_ID,
        name: 'Sprint Bugs',
        viewMode: 'board',
        filters: { priority: 'urgent', labelIds: [LABEL_A.id] },
        sort: { field: 'priority', dir: 'desc' },
        shared: false,
        ownerId: 'u1',
        mine: true,
        canChange: true,
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'v2',
        projectId: PROJECT_ID,
        name: 'Team QA',
        viewMode: 'list',
        filters: {},
        sort: null,
        shared: true,
        ownerId: 'u2',
        mine: false,
        canChange: false,
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    queryClientState.current.setQueryData(['projects', 'savedView', 'list', { projectId: PROJECT_ID }], { views });
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSavedViewsBar
          slug="demo-org"
          projectId={PROJECT_ID}
          viewMode="board"
          filters={{}}
          sort={null}
          onApply={() => undefined}
        />,
      ),
    );
    expect(html).toContain('data-testid="project-saved-views-bar"');
    expect(html).toContain('Sprint Bugs');
    expect(html).toContain('Team QA');
    expect(html).toContain(catalog('vi').projects.softwareMeta.savedViews.sharedBadge);
  });

  it('builds valid bulk update payloads and honors <= 50 task cap', () => {
    expect(buildBulkUpdatePayload(PROJECT_ID, ['10000000-0000-4000-8000-000000000001'], INITIAL_BULK_DRAFT)).toBeNull();

    const tooMany = Array.from({ length: 51 }, (_, i) => `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
    expect(
      buildBulkUpdatePayload(PROJECT_ID, tooMany, { ...INITIAL_BULK_DRAFT, priority: 'urgent' }),
    ).toBeNull();

    const payload = buildBulkUpdatePayload(PROJECT_ID, [tooMany[0]!], {
      ...INITIAL_BULK_DRAFT,
      columnId: COLUMNS[1]!.id,
      priority: 'urgent',
      assigneeValue: '__unassign__',
      milestoneValue: '__clear__',
      cycleValue: '__clear__',
      addLabelIds: [LABEL_A.id],
      removeLabelIds: [LABEL_B.id],
    });
    expect(payload).toEqual({
      projectId: PROJECT_ID,
      taskIds: [tooMany[0]!],
      columnId: COLUMNS[1]!.id,
      priority: 'urgent',
      assigneePositionId: null,
      milestoneId: null,
      cycleId: null,
      addLabelIds: [LABEL_A.id],
      removeLabelIds: [LABEL_B.id],
    });
  });

  it('renders bulk checkboxes with >= 44px mobile touch targets on Board and List + floating ProjectBulkActionBar', () => {
    const t1 = makeCard({ id: '10000000-0000-4000-8000-000000000001', title: 'Card One' });
    const t2 = makeCard({ id: '10000000-0000-4000-8000-000000000002', title: 'Card Two' });

    const boardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="board"
          tasks={[t1, t2]}
          seats={[SEAT]}
          columns={COLUMNS}
          labels={[LABEL_A, LABEL_B]}
          milestones={[MILESTONE]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          selectedTaskIds={[t1.id]}
          onToggleTaskSelect={() => undefined}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(boardHtml).toContain('data-testid="task-bulk-select"');
    expect(boardHtml).toContain('aria-checked="true"');
    expect(boardHtml).toContain('size-11');

    const listHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="list"
          tasks={[t1, t2]}
          seats={[SEAT]}
          columns={COLUMNS}
          labels={[LABEL_A, LABEL_B]}
          milestones={[MILESTONE]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          selectedTaskIds={[t1.id]}
          onToggleTaskSelect={() => undefined}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(listHtml).toContain('data-testid="task-bulk-select"');
    expect(listHtml).toContain('aria-checked="true"');

    const bulkBarHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBulkActionBar
          slug="demo-org"
          projectId={PROJECT_ID}
          selectedTaskIds={[t1.id, t2.id]}
          columns={COLUMNS}
          seats={[SEAT]}
          milestones={[MILESTONE]}
          cycles={[]}
          labels={[LABEL_A, LABEL_B]}
          cyclesEnabled={false}
          onClearSelection={() => undefined}
        />,
      ),
    );
    expect(bulkBarHtml).toContain('data-testid="project-bulk-action-bar"');
    expect(bulkBarHtml).toContain('data-testid="bulk-column-select"');
    expect(bulkBarHtml).toContain('data-testid="bulk-priority-select"');
    expect(bulkBarHtml).toContain('data-testid="bulk-apply-button"');
  });
});
