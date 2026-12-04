// SPDX-License-Identifier: AGPL-3.0-only
// UI and SSR checks for Wave 11 Slice 1: Priority, Issue Type, Project Labels & Milestones (#6339, ADR-0064).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectLabel, ProjectMilestone, ProjectSeat, ProjectTaskCard } from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { stringArraysEqual } from '../src/lib/projects.ts';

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

vi.mock('../src/components/form-panel.tsx', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/components/form-panel.tsx')>();
  const { createElement, Fragment } = await import('react');
  return {
    ...original,
    FormPanel: (p: {
      open?: boolean;
      formId?: string;
      outside?: ReactNode;
      footer: ReactNode | ((requestClose: () => void) => ReactNode);
      children: ReactNode;
    }) => {
      if (p.open === false) return null;
      const renderedFooter = typeof p.footer === 'function' ? p.footer(() => undefined) : p.footer;
      return createElement(
        Fragment,
        null,
        createElement('form', { id: p.formId ?? 'panel-form' }, p.children),
        p.outside,
        renderedFooter,
      );
    },
  };
});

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
const { ProjectMilestonesStrip } = await import('../src/components/project-milestones-panel.tsx');
const { EditProjectTaskDialog } = await import('../src/components/project-task-dialog.tsx');
const { buildProjectBoardInput } = await import('../src/routes/projects.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '10000000-0000-4000-8000-000000000001';

const makeLabel = (index: number, colorToken: ProjectLabel['colorToken'] = 'primary'): ProjectLabel => ({
  id: `30000000-0000-4000-8000-00000000000${index}`,
  projectId: PROJECT_ID,
  name: `Label ${index}`,
  colorToken,
  description: null,
  taskCount: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
});

const makeMilestone = (overrides: Partial<ProjectMilestone> = {}): ProjectMilestone => ({
  id: '40000000-0000-4000-8000-000000000001',
  projectId: PROJECT_ID,
  name: 'v1.0 Launch',
  description: 'Ship pilot checklist',
  targetOn: '2026-12-20',
  status: 'open',
  sortKey: '0|000001',
  taskCount: 5,
  doneTaskCount: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const makeCard = (overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard => ({
  id: '20000000-0000-4000-8000-000000000001',
  title: 'Kiểm tra chứng từ',
  description: null,
  status: 'todo',
  assigneePositionId: null,
  due: null,
  checklist: [],
  tainted: false,
  checkedOut: false,
  commentCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  addedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const seats: ProjectSeat[] = [
  {
    id: '50000000-0000-4000-8000-000000000001',
    title: 'Kỹ sư nền tảng',
    status: 'active',
    onProject: true,
    holder: null,
  },
];

describe('Wave 11 Slice 1 UI (#6339)', () => {
  it('renders zero priority/type/label/milestone badges on default tasks in board and list views', () => {
    const defaultTask = makeCard({ priority: 'none', issueType: 'task', milestoneId: null, milestoneName: null, labels: [] });
    for (const view of ['board', 'list'] as const) {
      const html = renderToStaticMarkup(
        wrap(
          'vi',
          <ProjectBoardView
            slug="demo-org"
            view={view}
            tasks={[defaultTask]}
            seats={seats}
            canEdit={false}
            includeCancelled={false}
            creatingTask={false}
            onMoveStatus={() => undefined}
            onCreateTask={() => undefined}
            onEditTask={() => undefined}
            onRemoveTask={() => undefined}
          />,
        ),
      );
      expect(html).not.toContain('data-testid="task-priority-badge"');
      expect(html).not.toContain('data-testid="task-issue-type-badge"');
      expect(html).not.toContain('data-testid="task-milestone-badge"');
      expect(html).not.toContain('data-testid="task-label-chip"');
      expect(html).not.toContain('data-testid="task-label-overflow-badge"');
    }
  });

  it('renders non-default priority, issue type, milestone, 3 labels, and +N overflow pill in board and list views', () => {
    const labels = [
      makeLabel(1, 'destructive'),
      makeLabel(2, 'label-blue'),
      makeLabel(3, 'label-green'),
      makeLabel(4, 'label-purple'),
      makeLabel(5, 'warning'),
    ];
    const milestone = makeMilestone();
    const richTask = makeCard({
      priority: 'urgent',
      issueType: 'bug',
      milestoneId: milestone.id,
      milestoneName: milestone.name,
      labels,
    });

    for (const view of ['board', 'list'] as const) {
      const html = renderToStaticMarkup(
        wrap(
          'vi',
          <ProjectBoardView
            slug="demo-org"
            view={view}
            tasks={[richTask]}
            seats={seats}
            labels={labels}
            milestones={[milestone]}
            canEdit={false}
            includeCancelled={false}
            creatingTask={false}
            onMoveStatus={() => undefined}
            onCreateTask={() => undefined}
            onEditTask={() => undefined}
            onRemoveTask={() => undefined}
          />,
        ),
      );
      expect(html).toContain('data-testid="task-priority-badge"');
      expect(html).toContain('Khẩn cấp');
      expect(html).toContain('data-testid="task-issue-type-badge"');
      expect(html).toContain('Lỗi');
      expect(html).toContain('data-testid="task-milestone-badge"');
      expect(html).toContain('v1.0 Launch');
      expect(html.match(/data-testid="task-label-chip"/g)?.length).toBe(3);
      expect(html).toContain('data-testid="task-label-overflow-badge"');
      expect(html).toContain('+2');
    }
  });

  it('hides ProjectMilestonesStrip when empty and shows milestone progress counts when populated', () => {
    const emptyHtml = renderToStaticMarkup(
      wrap('vi', <ProjectMilestonesStrip milestones={[]} selectedMilestoneId="" onSelectMilestoneId={() => undefined} />),
    );
    expect(emptyHtml).toBe('');

    const ms = makeMilestone({ taskCount: 8, doneTaskCount: 5 });
    const stripHtml = renderToStaticMarkup(
      wrap('vi', <ProjectMilestonesStrip milestones={[ms]} selectedMilestoneId={ms.id} onSelectMilestoneId={() => undefined} />),
    );
    expect(stripHtml).toContain('data-testid="project-milestones-strip"');
    expect(stripHtml).toContain('v1.0 Launch');
    expect(stripHtml).toContain('Xong 5/8');
  });

  it('passes software metadata filters cleanly in buildProjectBoardInput and omits empty values', () => {
    const minimal = buildProjectBoardInput({
      projectId: PROJECT_ID,
      positionId: '',
      includeCancelled: false,
      cycleFilter: { mode: 'all' },
      priorityFilter: '',
      issueTypeFilter: '',
      labelFilter: '',
      milestoneFilter: '',
      filters: { v: 1, all: [] },
      sort: null,
    });
    expect(minimal).toEqual({ projectId: PROJECT_ID });

    const labelId = '30000000-0000-4000-8000-000000000001';
    const milestoneId = '40000000-0000-4000-8000-000000000001';
    const filtered = buildProjectBoardInput({
      projectId: PROJECT_ID,
      positionId: '',
      includeCancelled: false,
      cycleFilter: { mode: 'all' },
      priorityFilter: 'high',
      issueTypeFilter: 'bug',
      labelFilter: labelId,
      milestoneFilter: milestoneId,
      filters: { v: 1, all: [] },
      sort: null,
    });
    expect(filtered).toEqual({
      projectId: PROJECT_ID,
      priority: ['high'],
      issueType: ['bug'],
      labelId,
      milestoneId,
    });
    expect(stringArraysEqual(['b', 'a', 'b'], ['a', 'b'])).toBe(true);
  });

  it('renders EditProjectTaskDialog software metadata selectors cleanly', () => {
    const label = makeLabel(1, 'label-teal');
    const milestone = makeMilestone();
    const task = makeCard({
      priority: 'high',
      issueType: 'feature',
      milestoneId: milestone.id,
      milestoneName: milestone.name,
      labels: [label],
    });
    const html = renderToStaticMarkup(
      wrap(
        'en',
        <EditProjectTaskDialog
          slug="demo-org"
          projectId={PROJECT_ID}
          canWrite
          task={task}
          seats={seats}
          labels={[label]}
          milestones={[milestone]}
          open
          onOpenChange={() => undefined}
        />,
      ),
    );
    expect(html).toContain('data-testid="edit-task-priority-select"');
    expect(html).toContain('data-testid="edit-task-issue-type-select"');
    expect(html).toContain('data-testid="edit-task-milestone-select"');
    expect(html).toContain(`data-testid="task-label-option-${label.id}"`);
  });
});
