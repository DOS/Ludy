// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 23 Slice 1 TaskDetailWorkspace OKR Goal alignment (#9408, Refs #9407):
//   1) Hides OKR section cleanly when projects_goals_enabled is false or task is standalone
//   2) Renders direct + inherited (milestone/project) Goal/KR badges, progressbars, deduplication, and >= 44px mobile targets
//   3) Writer/manager Popover picker search, 0ms optimistic attach/detach, real linkId swap, and same-org error rollback
//   4) Cross-org (#9331) & cache-clear/bumpCacheEpoch (#9364) isolation guards abort stale rollbacks without poisoning new org
//   5) Enforces read-only gating for viewer, non-manager member, archived project, and checkedOut task
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cloneElement, createContext, isValidElement, useContext, useState, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectBoard, ProjectGoalAlignmentBadge, ProjectGoalView, ProjectTaskGoalAlignmentResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  modules: ['kernel', 'projects', 'notes', 'meetings', 'social'] as string[],
  calls: [] as Array<{ route: string; input: unknown }>,
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  toasts: [] as Array<{ message: string; kind?: string | undefined }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY, refetchOnMount: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const invokeMutation = (route: string, input: unknown) => {
    state.calls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({ ok: true });
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const key = args && 'input' in args ? [...path, args.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached = state.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.resolve(null);
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invokeMutation(path.join('.'), vars),
          });
        }
        if (prop === 'call') return (vars?: unknown) => invokeMutation(path.join('.'), vars);
        if (prop === 'key' || prop === 'queryKey') {
          return (args?: { input?: unknown }) => (args && 'input' in args ? [...path, args.input] : path);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: state.modules }) }));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, kind?: string | undefined) => {
    state.toasts.push(kind !== undefined ? { message, kind } : { message });
  },
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useParams: () => ({ slug: state.currentOrg ?? 'org-a', id: TASK_ID }),
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      className?: string;
    } & Record<string, unknown>) => {
      const href = Object.entries(params ?? {}).reduce((acc, [k, v]) => acc.replace(`$${k}`, v), to);
      return createElement('a', { href, className, 'data-testid': rest['data-testid'] }, children);
    },
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (v: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return <PopoverCtx.Provider value={{ open: isOpen, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({
      render,
      children,
      onClick,
      ...rest
    }: { render?: ReactNode; children?: ReactNode; onClick?: (e: unknown) => void } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const isDisabled =
        Boolean(rest.disabled) || (isValidElement(render) && Boolean((render.props as { disabled?: boolean }).disabled));
      const handleClick = (e: unknown) => {
        if (isDisabled) return;
        onClick?.(e);
        ctx.setOpen(!ctx.open);
      };
      if (isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick: handleClick }, children);
      }
      return (
        <button type="button" onClick={handleClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({
      children,
      align: _align,
      side: _side,
      sideOffset: _sideOffset,
      container: _container,
      ...rest
    }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div {...rest}>{children}</div>
    ),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 registers input/change handlers cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { TaskDetailWorkspace } = await import('../src/components/tasks/task-detail-workspace.tsx');

const TASK_ID = '20000000-0000-4000-8000-000000009408';
const PROJECT_ID = '10000000-0000-4000-8000-000000009408';
const MILESTONE_ID = '30000000-0000-4000-8000-000000009408';
const GOAL_DIRECT_ID = '40000000-0000-4000-8000-000000000001';
const GOAL_KR_ID = '40000000-0000-4000-8000-000000000002';
const GOAL_MS_ID = '40000000-0000-4000-8000-000000000003';
const GOAL_PROJ_ID = '40000000-0000-4000-8000-000000000004';
const LINK_DIRECT_ID = '50000000-0000-4000-8000-000000000001';
const LINK_MS_ID = '50000000-0000-4000-8000-000000000002';
const LINK_PROJ_ID = '50000000-0000-4000-8000-000000000003';

function makeBadge(overrides: Partial<ProjectGoalAlignmentBadge> & { id: string; linkId: string; title: string }): ProjectGoalAlignmentBadge {
  return {
    quarter: '2027-Q2',
    status: 'active',
    progressMode: 'auto_tasks',
    computedProgressPct: '45',
    ...overrides,
  };
}

function makeGoalView(overrides: Partial<ProjectGoalView> & { id: string; title: string }): ProjectGoalView {
  return {
    parentGoalId: null,
    description: null,
    quarter: '2027-Q2',
    targetDate: null,
    status: 'active',
    health: 'on_track',
    progressMode: 'auto_tasks',
    metricType: 'percent',
    targetValue: null,
    currentValue: null,
    unit: null,
    manualProgressPct: '0',
    computedProgressPct: '40',
    visibleDoneCount: 2,
    visibleTotalCount: 5,
    childGoalCount: 0,
    lastCheckinNote: null,
    lastCheckinAt: null,
    lastCheckinBy: null,
    lastCheckinByName: null,
    staleCheckin: false,
    ownerUserId: 'u-1',
    ownerName: 'Minh',
    hrOkrObjectiveId: null,
    hrOkrKeyResultId: null,
    hrAlignment: null,
    canEdit: true,
    canReassignOwner: true,
    links: [],
    createdAt: '2027-05-01T00:00:00.000Z',
    updatedAt: '2027-05-01T00:00:00.000Z',
    ...overrides,
  };
}

function seedQueries(opts: {
  goalsEnabled?: boolean;
  directGoals?: ProjectGoalAlignmentBadge[];
  milestoneGoals?: ProjectGoalAlignmentBadge[];
  projectGoals?: ProjectGoalAlignmentBadge[];
  canManage?: boolean;
  canWrite?: boolean;
  projectStatus?: 'active' | 'archived';
  availableGoals?: ProjectGoalView[];
  omitTaskFromBoard?: boolean;
} = {}) {
  const qc = state.client;
  const boardKey = ['projects', 'board', { projectId: PROJECT_ID, includeCancelled: true }];
  qc.setQueryData(boardKey, {
    goalsEnabled: opts.goalsEnabled ?? true,
    project: {
      id: PROJECT_ID,
      name: 'Launch OKR Portal',
      status: opts.projectStatus ?? 'active',
      canManage: opts.canManage ?? true,
      canWrite: opts.canWrite ?? true,
      githubEnabled: false,
      goals: opts.projectGoals ?? [],
    },
    milestones: [
      {
        id: MILESTONE_ID,
        projectId: PROJECT_ID,
        name: 'Milestone 1',
        description: null,
        targetOn: '2027-06-30',
        status: 'open',
        sortKey: '0001',
        createdAt: '2027-05-01T00:00:00.000Z',
        updatedAt: '2027-05-01T00:00:00.000Z',
        taskCount: 1,
        doneTaskCount: 0,
        goals: opts.milestoneGoals ?? [],
      },
    ],
    tasks: opts.omitTaskFromBoard
      ? []
      : [
          {
            id: TASK_ID,
            title: 'Triển khai liên kết OKR',
            taskKey: 'OKR-1',
            issueType: 'task',
            milestoneId: MILESTONE_ID,
            goals: opts.directGoals ?? [],
          },
        ],
    customFields: [],
  } as unknown as ProjectBoard);
  if (opts.omitTaskFromBoard) {
    qc.setQueryData(['projects', 'task', 'goalAlignment', { projectId: PROJECT_ID, taskId: TASK_ID }], {
      goalsEnabled: opts.goalsEnabled ?? true,
      directGoals: opts.directGoals ?? [],
      milestoneGoals: opts.milestoneGoals ?? [],
      projectGoals: opts.projectGoals ?? [],
    } satisfies ProjectTaskGoalAlignmentResult);
  }

  qc.setQueryData(['projects', 'listDependencies', { projectId: PROJECT_ID, taskId: TASK_ID }], { edges: [] });
  qc.setQueryData(['projects', 'customFields', 'list', { projectId: PROJECT_ID }], { fields: [] });
  qc.setQueryData(['projects', 'task', 'listSubIssues', { projectId: PROJECT_ID, taskId: TASK_ID }], {
    parent: null,
    subIssues: [],
    subIssueCount: 0,
    subIssueDoneCount: 0,
  });
  qc.setQueryData(['projects', 'task', 'attachmentsList', { projectId: PROJECT_ID, taskId: TASK_ID }], {
    projectTaskId: 'pt-1',
    attachments: [],
  });
  qc.setQueryData(['notes', 'panel', { targetType: 'kernel.task', targetId: TASK_ID }], {
    pinned: [],
    latest: [],
    todos: [],
  });
  qc.setQueryData(['projects', 'goal', 'list', { includeArchived: false, includeHrOptions: false }], {
    goalsEnabled: opts.goalsEnabled ?? true,
    canToggleGoals: true,
    canCreateGoals: true,
    hrAvailable: false,
    hrOkrOptions: [],
    goals: opts.availableGoals ?? [
      makeGoalView({ id: GOAL_DIRECT_ID, title: 'Mục tiêu Tăng trưởng Q2', childGoalCount: 1, computedProgressPct: '65' }),
      makeGoalView({
        id: GOAL_KR_ID,
        parentGoalId: GOAL_DIRECT_ID,
        title: 'KR1: Đạt 100 khách mới',
        computedProgressPct: '30',
      }),
    ],
  });
}

function makeWorkspaceElement(opts: {
  slug?: string;
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  checkedOut?: boolean;
  withProject?: boolean;
  locale?: 'vi' | 'en';
} = {}) {
  const locale = opts.locale ?? 'vi';
  const role = opts.role ?? 'owner';
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        <TaskDetailWorkspace
          slug={opts.slug ?? 'org-a'}
          detail={{
            task: {
              id: TASK_ID,
              title: 'Triển khai liên kết OKR',
              kind: 'human',
              status: 'in_progress',
              description: null,
              assigneePositionId: null,
              parentTaskId: null,
              source: 'human',
              sourceRef: null,
              requestDepth: 0,
              tainted: false,
              createdByType: 'user',
              due: null,
              checklist: [],
              revision: 3,
              fence: '0',
              checkedOut: opts.checkedOut === true,
              createdAt: '2027-05-01T00:00:00.000Z',
            } as unknown as Parameters<typeof TaskDetailWorkspace>[0]['detail']['task'],
            comments: [],
            proposal: null,
          }}
          org={{
            role,
            members: [{ userId: 'u-1', displayName: 'Minh', email: 'minh@example.com', role }],
          } as unknown as Parameters<typeof TaskDetailWorkspace>[0]['org']}
          chart={{ root: [], positions: [], agents: [], killSwitches: [] } as unknown as Parameters<typeof TaskDetailWorkspace>[0]['chart']}
          perms={{ tasks: role !== 'viewer', write: role !== 'viewer' } as unknown as Parameters<typeof TaskDetailWorkspace>[0]['perms']}
          projectEntry={opts.withProject === false ? null : { taskId: TASK_ID, project: { id: PROJECT_ID, name: 'Launch OKR Portal' } }}
          projectRecurrence={null}
        />
      </IntlProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  state.currentOrg = 'org-a';
  state.calls.length = 0;
  state.mutationHandlers.clear();
  state.toasts.length = 0;
  state.client.clear();
});

describe('Wave 23 Slice 1: TaskDetailWorkspace OKR Goal Alignment (#9408)', () => {
  const domHarness = createScopedDomHarness();
  const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountWorkspace(opts: Parameters<typeof makeWorkspaceElement>[0] = {}) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(makeWorkspaceElement(opts));
    });
    return { container, root };
  }

  async function click(node: FakeDomNode | null) {
    expect(node).not.toBeNull();
    await act(async () => {
      node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
  }

  async function typeValue(node: FakeDomNode | null, next: string) {
    expect(node).not.toBeNull();
    await act(async () => {
      if (!node) return;
      valueSetter.call(node, next);
      node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
  }

  it('hides OKR section completely when projects_goals_enabled is false or task is standalone', () => {
    seedQueries({
      goalsEnabled: false,
      directGoals: [makeBadge({ id: GOAL_DIRECT_ID, linkId: LINK_DIRECT_ID, title: 'Hidden Goal' })],
    });
    const htmlOff = renderToStaticMarkup(makeWorkspaceElement());
    expect(htmlOff).not.toContain('task-detail-goals-section');
    expect(htmlOff).not.toContain('Hidden Goal');

    const htmlStandalone = renderToStaticMarkup(makeWorkspaceElement({ withProject: false }));
    expect(htmlStandalone).not.toContain('task-detail-goals-section');
  });

  it('renders direct + inherited Goal/KR badges, progress bars, deduplication, 44px mobile classes, and read-only gating', () => {
    const sharedDirectAndProject = makeBadge({
      id: GOAL_DIRECT_ID,
      linkId: LINK_DIRECT_ID,
      title: 'Mục tiêu Tăng trưởng Q2',
      computedProgressPct: '72',
    });
    const milestoneGoal = makeBadge({
      id: GOAL_MS_ID,
      linkId: LINK_MS_ID,
      title: 'Mục tiêu Cột mốc M1',
      quarter: '2027-Q3',
      computedProgressPct: '50',
    });
    const projectGoal = makeBadge({
      id: GOAL_PROJ_ID,
      linkId: LINK_PROJ_ID,
      title: 'Mục tiêu Cấp Dự án',
      computedProgressPct: '15',
    });

    seedQueries({
      goalsEnabled: true,
      directGoals: [sharedDirectAndProject],
      milestoneGoals: [milestoneGoal],
      projectGoals: [sharedDirectAndProject, projectGoal],
    });

    const html = renderToStaticMarkup(makeWorkspaceElement({ locale: 'vi' }));
    expect(html).toContain('data-testid="task-detail-goals-section"');
    expect(html).toContain('data-testid="task-detail-goals-manage-btn"');
    expect(html).toContain(`data-testid="task-detail-goal-badge-direct-${GOAL_DIRECT_ID}"`);
    expect(html).not.toContain(`data-testid="task-detail-goal-badge-inherited-${GOAL_DIRECT_ID}"`);
    expect(html).toContain(`data-testid="task-detail-goal-badge-inherited-${GOAL_MS_ID}"`);
    expect(html).toContain(`data-testid="task-detail-goal-badge-inherited-${GOAL_PROJ_ID}"`);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="72"');
    expect(html).toContain('max-md:min-h-11');

    // Viewer, non-manager member, archived project, and checkedOut tasks keep read-only display without link/unlink buttons.
    for (const roHtml of [
      renderToStaticMarkup(makeWorkspaceElement({ role: 'viewer' })),
      renderToStaticMarkup(makeWorkspaceElement({ checkedOut: true })),
    ]) {
      expect(roHtml).toContain('data-testid="task-detail-goals-section"');
      expect(roHtml).not.toContain('task-detail-goals-manage-btn');
      expect(roHtml).not.toContain(`task-detail-goal-unlink-${GOAL_DIRECT_ID}`);
    }

    seedQueries({ goalsEnabled: true, directGoals: [sharedDirectAndProject], canManage: false });
    const nonManagerHtml = renderToStaticMarkup(makeWorkspaceElement({ role: 'member' }));
    expect(nonManagerHtml).toContain('data-testid="task-detail-goals-section"');
    expect(nonManagerHtml).not.toContain('task-detail-goals-manage-btn');

    seedQueries({ goalsEnabled: true, directGoals: [sharedDirectAndProject], projectStatus: 'archived' });
    const archivedHtml = renderToStaticMarkup(makeWorkspaceElement());
    expect(archivedHtml).toContain('data-testid="task-detail-goals-section"');
    expect(archivedHtml).not.toContain('task-detail-goals-manage-btn');
  });

  it('supports Popover search + 0ms optimistic attach/detach + linkId swap + same-org rollback', async () => {
    seedQueries({ goalsEnabled: true, directGoals: [] });
    const deferredLink = createDeferred<{ linkId: string; goalId: string; projectId: string; milestoneId: null; taskId: string }>();
    const deferredUnlink = createDeferred<{ linkId: string; goalId: string; projectId: string; milestoneId: null; taskId: string }>();
    state.mutationHandlers.set('projects.goal.link', () => deferredLink.promise);
    state.mutationHandlers.set('projects.goal.unlink', () => deferredUnlink.promise);

    const { container } = await mountWorkspace();
    expect(container.querySelector('[data-testid="task-detail-goals-empty"]')).not.toBeNull();

    // Open Popover, filter for KR1 -> parent Objective + matching KR1 remain visible
    await click(container.querySelector('[data-testid="task-detail-goals-manage-btn"]'));
    const popover = container.querySelector('[data-testid="task-detail-goals-popover"]');
    expect(popover).not.toBeNull();

    const searchInput = container.querySelector('[data-testid="task-detail-goals-search"]');
    await typeValue(searchInput, '100 khách');
    expect(container.querySelector(`[data-testid="task-detail-goal-option-${GOAL_KR_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="task-detail-goal-option-${GOAL_DIRECT_ID}"]`)).not.toBeNull();

    // Click KR1 -> 0ms optimistic badge + checkbox state before server responds
    await click(container.querySelector(`[data-testid="task-detail-goal-option-${GOAL_KR_ID}"]`));
    expect(container.querySelector(`[data-testid="task-detail-goal-card-${GOAL_KR_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="task-detail-goal-badge-direct-${GOAL_KR_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="task-detail-goal-option-${GOAL_KR_ID}"]`)?.getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(state.calls.at(-1)?.route).toBe('projects.goal.link');

    // Settle link with real linkId -> subsequent detach sends real linkId and rolls back on error
    const serverLinkId = '55555555-5555-4555-8555-555555555555';
    await act(async () => {
      deferredLink.resolve({
        linkId: serverLinkId,
        goalId: GOAL_KR_ID,
        projectId: PROJECT_ID,
        milestoneId: null,
        taskId: TASK_ID,
      });
    });

    await click(container.querySelector(`[data-testid="task-detail-goal-unlink-${GOAL_KR_ID}"]`));
    expect(container.querySelector(`[data-testid="task-detail-goal-card-${GOAL_KR_ID}"]`)).toBeNull();
    expect(state.calls.at(-1)).toMatchObject({
      route: 'projects.goal.unlink',
      input: { linkId: serverLinkId },
    });

    await act(async () => {
      deferredUnlink.reject(new Error('Không thể gỡ mục tiêu lúc này'));
    });
    expect(container.querySelector(`[data-testid="task-detail-goal-card-${GOAL_KR_ID}"]`)).not.toBeNull();
    expect(state.toasts.some((item) => item.kind === 'error' && item.message.includes('Không thể gỡ'))).toBe(true);
  });

  it('aborts optimistic rollback on cross-org switch and bumpCacheEpoch (#9331, #9364)', async () => {
    seedQueries({ goalsEnabled: true, directGoals: [] });
    const deferredLink = createDeferred<unknown>();
    state.mutationHandlers.set('projects.goal.link', () => deferredLink.promise);

    const { container, root } = await mountWorkspace({ slug: 'org-a' });
    await click(container.querySelector('[data-testid="task-detail-goals-manage-btn"]'));
    await click(container.querySelector(`[data-testid="task-detail-goal-option-${GOAL_DIRECT_ID}"]`));
    expect(container.querySelector(`[data-testid="task-detail-goal-card-${GOAL_DIRECT_ID}"]`)).not.toBeNull();

    // Switch active org while Org A's link request is still in flight
    await act(async () => {
      state.currentOrg = 'org-b';
      state.client.clear();
      seedQueries({
        goalsEnabled: true,
        directGoals: [makeBadge({ id: GOAL_MS_ID, linkId: LINK_MS_ID, title: 'Org B Direct Goal' })],
      });
      root.render(makeWorkspaceElement({ slug: 'org-b' }));
    });

    await act(async () => {
      deferredLink.reject(new Error('Org A stale error'));
    });

    // Org B's direct goal stays intact and zero stale error toast surfaces in Org B
    expect(container.querySelector(`[data-testid="task-detail-goal-card-${GOAL_MS_ID}"]`)).not.toBeNull();
    expect(state.toasts).toHaveLength(0);

    // Same guard for bumpCacheEpoch during an in-flight unlink (#9364)
    const deferredUnlink = createDeferred<unknown>();
    state.mutationHandlers.set('projects.goal.unlink', () => deferredUnlink.promise);
    await click(container.querySelector(`[data-testid="task-detail-goal-unlink-${GOAL_MS_ID}"]`));
    expect(container.querySelector(`[data-testid="task-detail-goal-card-${GOAL_MS_ID}"]`)).toBeNull();

    bumpCacheEpoch(state.client);
    await act(async () => {
      deferredUnlink.reject(new Error('Pre-epoch error'));
    });
    expect(container.querySelector(`[data-testid="task-detail-goal-card-${GOAL_MS_ID}"]`)).toBeNull();
    expect(state.toasts).toHaveLength(0);
  });

  it('falls back cleanly to projects.task.goalAlignment when board omits task (>300 tasks) and updates optimistically', async () => {
    const msGoal = makeBadge({ id: GOAL_MS_ID, linkId: LINK_MS_ID, title: 'Mục tiêu Cột mốc M1', computedProgressPct: '50' });
    const projGoal = makeBadge({ id: GOAL_PROJ_ID, linkId: LINK_PROJ_ID, title: 'Mục tiêu Dự án', computedProgressPct: '20' });
    seedQueries({
      goalsEnabled: true,
      omitTaskFromBoard: true,
      directGoals: [],
      milestoneGoals: [msGoal],
      projectGoals: [projGoal],
    });
    const deferredLink = createDeferred<{ linkId: string; goalId: string; projectId: string; milestoneId: null; taskId: string }>();
    state.mutationHandlers.set('projects.goal.link', () => deferredLink.promise);

    const { container } = await mountWorkspace({ slug: 'org-a' });
    expect(container.querySelector(`[data-testid="task-detail-goal-badge-inherited-${GOAL_MS_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="task-detail-goal-badge-inherited-${GOAL_PROJ_ID}"]`)).not.toBeNull();

    await click(container.querySelector('[data-testid="task-detail-goals-manage-btn"]'));
    await click(container.querySelector(`[data-testid="task-detail-goal-option-${GOAL_KR_ID}"]`));
    expect(container.querySelector(`[data-testid="task-detail-goal-badge-direct-${GOAL_KR_ID}"]`)).not.toBeNull();

    await act(async () => {
      deferredLink.reject(new Error('Lỗi tạm thời'));
    });
    expect(container.querySelector(`[data-testid="task-detail-goal-badge-direct-${GOAL_KR_ID}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="task-detail-goal-badge-inherited-${GOAL_MS_ID}"]`)).not.toBeNull();
  });
});
