// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for global /tasks Due Date, Priority columns, overdue highlight, and safe inline quick-edit (Refs #13876).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectBoard, ProjectListResult, ProjectTaskCard, ProjectTaskProjectEntry } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';

const authState = vi.hoisted(() => ({ modules: ['projects', 'notes'] as string[] }));
const orgState = vi.hoisted(() => ({ slug: 'demo-org' as string | null }));
const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: authState.modules }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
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
  return {
    client: node([]),
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: queryClientState.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => orgState.slug,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: orgState.slug ?? 'demo-org' }),
    useSearch: () => ({}),
    useNavigate: () => () => Promise.resolve(),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      'data-testid'?: string;
      className?: string;
    }) => {
      const href = params
        ? Object.entries(params).reduce((acc, [k, v]) => acc.replace(`$${k}`, v), to)
        : to;
      return createElement('a', { href, 'data-testid': rest['data-testid'], className: rest.className }, children);
    },
  };
});

const {
  TASK_MAX_PRIORITY_BOARDS,
  TasksPage,
  captureInlineTaskGuard,
  collectPriorityBoardIds,
  formatTaskDueLabel,
  isInlineTaskGuardCurrent,
  patchPriorityInBoard,
  patchTaskInList,
  priorityByTaskFromBoards,
} = await import('../src/routes/tasks.tsx');

const P1 = '10000000-0000-4000-8000-000000000001';
const P2 = '10000000-0000-4000-8000-000000000002';
const T1 = '20000000-0000-4000-8000-000000000001';
const T2 = '20000000-0000-4000-8000-000000000002';
const T3 = '20000000-0000-4000-8000-000000000003';

function wrap(locale: 'vi' | 'en', node: ReactNode) {
  return (
    <QueryClientProvider client={queryClientState.current}>
      <IntlProvider locale={locale} timeZone="UTC" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function sampleBoard(projectId: string, name: string, status: 'active' | 'archived', tasks: Array<{ id: string; priority: ProjectTaskCard['priority'] }>): ProjectBoard {
  return {
    project: {
      id: projectId,
      name,
      description: null,
      ownerUserId: null,
      ownerName: null,
      status,
      visibility: 'org',
      cyclesEnabled: false,
      cycleDurationWeeks: 2,
      pointsEnabled: false,
      githubEnabled: false,
      taskKeyPrefix: null,
      billingMode: 'none',
      budgetAmount: null,
      budgetCurrency: null,
      budgetHours: null,
      defaultHourlyCostRate: null,
      clientPartyId: null,
      clientPartyName: null,
      startOn: null,
      targetOn: null,
      health: null,
      healthNote: null,
      healthUpdatedAt: null,
      canManage: true,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-10T00:00:00.000Z',
      members: [],
    },
    members: [],
    seats: [],
    isTeamOrg: false,
    viewerHasSeat: true,
    tasks: tasks.map((item) => ({
      id: item.id,
      title: 'Sample',
      status: 'todo',
      priority: item.priority,
      issueType: 'task',
      tainted: false,
      assigneePositionId: null,
      due: null,
      startOn: null,
      checklist: [],
      createdAt: '2026-11-10T00:00:00.000Z',
      columnId: null,
      position: 0,
      commentCount: 0,
      checkedOut: false,
      milestoneId: null,
      milestoneName: null,
      labels: [],
      customFields: [],
      cycleId: null,
      storyPoints: null,
      estimateHours: null,
      githubKey: null,
      parentTaskId: null,
      subIssueCount: 0,
      subIssueDoneCount: 0,
    })) as unknown as ProjectTaskCard[],
    totalVisible: tasks.length,
    hiddenByEntityCount: 0,
    truncated: false,
  } as unknown as ProjectBoard;
}

function seedBase(role: 'owner' | 'viewer' = 'owner', tasksOverride?: Array<Record<string, unknown>>) {
  queryClientState.current.clear();
  orgState.slug = 'demo-org';
  queryClientState.current.setQueryData(['org', 'get', {}], {
    orgId: '00000000-0000-4000-8000-000000000001',
    slug: 'demo-org',
    name: 'Demo',
    role,
    taxCode: null,
    vatFilingPeriod: null,
    address: null,
    contactEmail: null,
    inboundAddress: null,
    inboundDroppedCount: null,
    members: [],
    permissions: [],
    approvalPreset: 'founder',
    approvalPolicyVersion: 1,
  });
  queryClientState.current.setQueryData(['chart', 'get', {}], { root: [], positions: [], agents: [], killSwitches: [] });
  queryClientState.current.setQueryData(
    ['tasks', 'list', { status: ['todo', 'in_progress', 'waiting', 'in_review'] }],
    tasksOverride ?? [
      {
        id: T1,
        title: 'Submit monthly tax report',
        kind: 'human',
        status: 'todo',
        assigneePositionId: null,
        parentTaskId: null,
        source: 'human',
        sourceRef: null,
        requestDepth: 0,
        tainted: false,
        createdByType: 'user',
        due: '2020-01-05T10:00:00.000Z',
        checklist: [],
        revision: 3,
        createdAt: '2020-01-01T01:00:00.000Z',
      },
      {
        id: T2,
        title: 'Archive old contracts',
        kind: 'human',
        status: 'done',
        assigneePositionId: null,
        parentTaskId: null,
        source: 'human',
        sourceRef: null,
        requestDepth: 0,
        tainted: false,
        createdByType: 'user',
        due: '2020-01-05T10:00:00.000Z',
        checklist: [],
        revision: 1,
        createdAt: '2020-01-02T01:00:00.000Z',
      },
      {
        id: T3,
        title: 'Standalone follow-up',
        kind: 'human',
        status: 'in_progress',
        assigneePositionId: null,
        parentTaskId: null,
        source: 'human',
        sourceRef: null,
        requestDepth: 0,
        tainted: false,
        createdByType: 'user',
        due: null,
        checklist: [],
        revision: 2,
        createdAt: '2026-11-10T02:00:00.000Z',
      },
    ],
  );
}

describe('tasks inline quick-edit helpers (#13876)', () => {
  it('deduplicates and caps project board IDs in visible order', () => {
    const tasks = Array.from({ length: TASK_MAX_PRIORITY_BOARDS + 4 }, (_, i) => ({
      id: `task-${i}`,
    }));
    const projectMap = new Map(
      tasks.map((t, i) => [t.id, { id: `proj-${i % (TASK_MAX_PRIORITY_BOARDS + 3)}`, name: `P${i}` }]),
    );
    const ids = collectPriorityBoardIds(tasks, projectMap);
    expect(ids).toHaveLength(TASK_MAX_PRIORITY_BOARDS);
    expect(ids[0]).toBe('proj-0');
    expect(new Set(ids).size).toBe(TASK_MAX_PRIORITY_BOARDS);
  });

  it('maps task priorities and archived status from loaded boards', () => {
    const map = priorityByTaskFromBoards([
      sampleBoard(P1, 'Active', 'active', [{ id: T1, priority: 'urgent' }]),
      undefined,
      sampleBoard(P2, 'Archived', 'archived', [{ id: T2, priority: 'high' }]),
    ]);
    expect(map.get(T1)).toEqual({ priority: 'urgent', projectId: P1, archived: false });
    expect(map.get(T2)).toEqual({ priority: 'high', projectId: P2, archived: true });
    expect(map.get(T3)).toBeUndefined();
  });

  it('formats due dates in the caller timezone without hardcoding UTC+7', () => {
    const instant = '2026-12-29T02:00:00.000Z';
    expect(formatTaskDueLabel(instant, 'America/New_York')).toBe('28/12/2026');
    expect(formatTaskDueLabel(instant, 'Asia/Ho_Chi_Minh')).toBe('29/12/2026');
    expect(formatTaskDueLabel(null, 'UTC')).toBe('');
  });

  it('patches only the targeted field so concurrent status and due edits do not clobber each other', () => {
    const rows = [
      { id: T1, status: 'todo', due: null as string | null, revision: 1 },
      { id: T2, status: 'done', due: '2026-12-30T00:00:00.000Z', revision: 2 },
    ];
    const afterStatus = patchTaskInList(rows, T1, { status: 'in_progress' });
    const afterDue = patchTaskInList(afterStatus, T1, { due: '2026-12-31T23:59:00.000Z' });
    expect(afterDue[0]).toEqual({ id: T1, status: 'in_progress', due: '2026-12-31T23:59:00.000Z', revision: 1 });
    expect(afterDue[1]).toBe(rows[1]);

    const board = sampleBoard(P1, 'Active', 'active', [{ id: T1, priority: 'low' }]);
    const patched = patchPriorityInBoard(board, T1, 'urgent');
    expect(patched.tasks[0]?.priority).toBe('urgent');
    expect(board.tasks[0]?.priority).toBe('low');
  });

  it('invalidates mutation guards when org slug or cache epoch changes', () => {
    orgState.slug = 'org-a';
    const guard = captureInlineTaskGuard(queryClientState.current);
    expect(isInlineTaskGuardCurrent(queryClientState.current, guard)).toBe(true);

    orgState.slug = 'org-b';
    expect(isInlineTaskGuardCurrent(queryClientState.current, guard)).toBe(false);

    orgState.slug = 'org-a';
    expect(isInlineTaskGuardCurrent(queryClientState.current, guard)).toBe(true);

    bumpCacheEpoch(queryClientState.current);
    expect(isInlineTaskGuardCurrent(queryClientState.current, guard)).toBe(false);
  });
});

describe('TasksPage due date, priority, and inline quick-edit SSR (#13876)', () => {
  it('renders Due Date, overdue badge only on open overdue tasks, Priority controls, and inline Status for editors', () => {
    authState.modules = ['projects', 'notes'];
    seedBase('owner');
    const listResult: ProjectListResult = {
      canWrite: true,
      truncated: false,
      projects: [
        {
          id: P1,
          name: 'Tax Close',
          description: null,
          ownerUserId: null,
          ownerName: null,
          status: 'active',
          visibility: 'org',
          memberCount: 1,
          openTaskCount: 1,
          doneTaskCount: 0,
          canManage: true,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-10T00:00:00.000Z',
        },
        {
          id: P2,
          name: 'Old Archive',
          description: null,
          ownerUserId: null,
          ownerName: null,
          status: 'archived',
          visibility: 'org',
          memberCount: 1,
          openTaskCount: 0,
          doneTaskCount: 1,
          canManage: true,
          createdAt: '2025-11-01T00:00:00.000Z',
          updatedAt: '2025-11-10T00:00:00.000Z',
        },
      ],
    };
    queryClientState.current.setQueryData(['projects', 'list', {}], listResult);
    queryClientState.current.setQueryData(['projects', 'taskProjects', { taskIds: [T1, T2, T3] }], [
      { taskId: T1, project: { id: P1, name: 'Tax Close' } },
      { taskId: T2, project: { id: P2, name: 'Old Archive' } },
    ] satisfies ProjectTaskProjectEntry[]);
    queryClientState.current.setQueryData(['projects', 'board', { projectId: P1, includeCancelled: true }], sampleBoard(P1, 'Tax Close', 'active', [{ id: T1, priority: 'urgent' }]));
    queryClientState.current.setQueryData(['projects', 'board', { projectId: P2, includeCancelled: true }], sampleBoard(P2, 'Old Archive', 'archived', [{ id: T2, priority: 'high' }]));

    const htmlEn = renderToStaticMarkup(wrap('en', <TasksPage />));
    expect(htmlEn).not.toContain('<form');
    expect(htmlEn).toContain('>Priority<');
    expect(htmlEn).toContain('>Due date<');
    expect(htmlEn).toContain('data-testid="task-inline-status"');
    expect(htmlEn).toContain('data-testid="task-inline-due-trigger"');
    expect(htmlEn).toContain('data-testid="task-inline-priority"');
    // T1 is in active project (editable), T2 is in archived project (read-only badge).
    expect(htmlEn).toContain('data-testid="task-priority-badge"');
    // Only T1 (open + past due) gets an overdue badge; T2 (done) does not.
    const overdueMatches = htmlEn.match(/data-testid="task-overdue-badge"/g) ?? [];
    expect(overdueMatches).toHaveLength(1);
    expect(htmlEn).toContain('aria-label="Status for Submit monthly tax report"');
    expect(htmlEn).toContain('aria-label="Priority for Submit monthly tax report"');
    expect(htmlEn).toContain('data-overdue="true"');
    expect(htmlEn).toContain('bg-destructive/5');

    const htmlVi = renderToStaticMarkup(wrap('vi', <TasksPage />));
    expect(htmlVi).toContain('>Ưu tiên<');
    expect(htmlVi).toContain('>Hạn<');
    expect(htmlVi).toContain('>Quá hạn<');
    expect(htmlVi).toContain('Chưa đặt hạn');
    // Status select keeps enough minimum width so Vietnamese labels are not clipped (#13937).
    expect(htmlVi).toContain('min-w-36 max-w-full max-sm:w-full');
    expect(htmlVi).toContain('>Cần làm<');
    expect(htmlVi).toContain('>Đang làm<');
    expect(htmlVi).toContain('>Đang chờ<');
    expect(htmlVi).toContain('>Chờ duyệt<');
    expect(htmlVi).toContain('>Xong<');
    expect(htmlVi).toContain('>Đã hủy<');
  });

  it('keeps viewers strictly read-only with no inline edit controls', () => {
    authState.modules = ['projects', 'notes'];
    seedBase('viewer');
    queryClientState.current.setQueryData(['projects', 'list', {}], {
      canWrite: false,
      truncated: false,
      projects: [],
    } satisfies ProjectListResult);
    queryClientState.current.setQueryData(['projects', 'taskProjects', { taskIds: [T1, T2, T3] }], [
      { taskId: T1, project: { id: P1, name: 'Tax Close' } },
    ] satisfies ProjectTaskProjectEntry[]);
    queryClientState.current.setQueryData(['projects', 'board', { projectId: P1, includeCancelled: true }], sampleBoard(P1, 'Tax Close', 'active', [{ id: T1, priority: 'high' }]));

    const html = renderToStaticMarkup(wrap('en', <TasksPage />));
    expect(html).not.toContain('data-testid="task-inline-status"');
    expect(html).not.toContain('data-testid="task-inline-due-trigger"');
    expect(html).not.toContain('data-testid="task-inline-priority"');
    expect(html).toContain('data-testid="task-priority-badge"');
    expect(html).toContain('data-testid="task-overdue-badge"');
  });

  it('hides Priority column cleanly when Projects module is disabled while keeping Due Date and Status quick-edit', () => {
    authState.modules = ['notes'];
    seedBase('owner');
    const html = renderToStaticMarkup(wrap('en', <TasksPage />));
    expect(html).not.toContain('>Priority<');
    expect(html).not.toContain('data-testid="task-priority-cell"');
    expect(html).toContain('>Due date<');
    expect(html).toContain('data-testid="task-inline-status"');
    expect(html).toContain('data-testid="task-inline-due-trigger"');
    expect(html).toContain('data-testid="task-overdue-badge"');
  });

  it('keeps mobile 375px touch targets, semantic tokens, and zero em dashes in tasks.tsx', () => {
    const src = readFileSync(join(import.meta.dirname, '../src/routes/tasks.tsx'), 'utf8');
    expect(src).toContain('stacked');
    expect(src).toContain('max-sm:min-h-11');
    expect(src).toContain('min-h-11 text-xs sm:min-h-8');
    expect(src).toContain('max-w-[calc(100vw-2rem)]');
    expect(src).not.toContain('Asia/Ho_Chi_Minh');
    expect(src).not.toContain('UTC+7');
    expect(src).not.toContain('\u2014');
    expect(src).not.toMatch(/\b(?:bg|text|border)-(?:red|green|blue|yellow|amber|emerald|rose|orange|slate|gray|zinc|purple|pink)-\d{2,3}\b/);
  });
});
