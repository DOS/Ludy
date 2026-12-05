// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM round-trip tests for multi-value priorities & issueTypes saved views (#6508, Refs #6486).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectBoardInput,
  ProjectSavedView,
  ProjectSavedViewFilters,
  ProjectSavedViewMode,
  ProjectSavedViewSort,
  ProjectTaskIssueType,
  ProjectTaskPriority,
} from '@ludy/kernel-contract';
import type { ProjectSavedViewState } from '../src/components/project-saved-views-bar.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  views: [] as ProjectSavedView[],
  saveCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      apply: (_target, _thisArg, argArray) => {
        const route = path.join('.');
        const input = (argArray[0] ?? {}) as Record<string, unknown>;
        if (route === 'projects.savedView.save') {
          testState.saveCalls.push(input);
          const viewId = typeof input.viewId === 'string' ? input.viewId : '00000000-0000-4000-8000-000000000099';
          const filters = (input.filters ?? {}) as ProjectSavedViewFilters;
          const sort = (input.sort ?? null) as ProjectSavedViewSort | null;
          const existing = testState.views.find((v) => v.id === viewId);
          const updated: ProjectSavedView = existing
            ? {
                ...existing,
                viewMode: (input.viewMode as ProjectSavedViewMode | undefined) ?? existing.viewMode,
                filters,
                sort,
                updatedAt: '2026-12-05T08:00:00.000Z',
              }
            : {
                id: viewId,
                projectId: String(input.projectId),
                name: String(input.name ?? 'New View'),
                viewMode: (input.viewMode as ProjectSavedViewMode | undefined) ?? 'board',
                filters,
                sort,
                shared: Boolean(input.shared),
                ownerId: 'u1',
                mine: true,
                canChange: true,
                updatedAt: '2026-12-05T08:00:00.000Z',
              };
          testState.views = existing
            ? testState.views.map((v) => (v.id === viewId ? updated : v))
            : [...testState.views, updated];
          return Promise.resolve({ viewId: updated.id, view: updated });
        }
        return Promise.resolve({});
      },
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : [...path, null],
              queryFn: async () => {
                if (route === 'org.get') return { role: 'member' };
                if (route === 'projects.savedView.list') return { views: testState.views };
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });

  const apiRoot = makeApi([]);
  return {
    clientForOrg: () => apiRoot,
    orpc: apiRoot,
    queryClient: testState.queryClient,
    errorMessage: String,
  };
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  ProjectSavedViewsBar,
  resolveSavedViewIssueTypes,
  resolveSavedViewPriorities,
} = await import('../src/components/project-saved-views-bar.tsx');
const { buildProjectBoardInput, buildProjectSavedViewFilters } = await import('../src/routes/projects.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const VIEW_MULTI_ID = '00000000-0000-4000-8000-000000000011';
const VIEW_SINGLE_ID = '00000000-0000-4000-8000-000000000012';
const LABEL_ID = '30000000-0000-4000-8000-000000000001';

describe('ProjectSavedViewsBar multi-value priorities/issueTypes mounted round-trip (#6508)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.saveCalls = [];
    testState.views = [
      {
        id: VIEW_MULTI_ID,
        projectId: PROJECT_ID,
        name: 'Urgent + High Bugs & Features',
        viewMode: 'board',
        filters: {
          priorities: ['urgent', 'high'],
          issueTypes: ['bug', 'feature'],
          labelIds: [LABEL_ID],
        },
        sort: null,
        shared: false,
        ownerId: 'u1',
        mine: true,
        canChange: true,
        updatedAt: '2026-12-05T07:00:00.000Z',
      },
      {
        id: VIEW_SINGLE_ID,
        projectId: PROJECT_ID,
        name: 'Medium Improvements',
        viewMode: 'list',
        filters: {
          priority: 'medium',
          issueType: 'improvement',
        },
        sort: null,
        shared: false,
        ownerId: 'u1',
        mine: true,
        canChange: true,
        updatedAt: '2026-12-05T07:00:00.000Z',
      },
    ];
    testState.queryClient.clear();
    testState.queryClient.setQueryData(['org', 'get', null], { role: 'member' });
    testState.queryClient.setQueryData(['projects', 'savedView', 'list', { projectId: PROJECT_ID }], {
      views: testState.views,
    });
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('losslessly restores multi-value priorities/issueTypes, preserves them on re-save, and keeps single-value views clean', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const controls: {
      latestBoardInput: ProjectBoardInput | null;
      setSort: ((next: ProjectSavedViewSort | null) => void) | null;
      setPriorities: ((next: ProjectTaskPriority[]) => void) | null;
    } = {
      latestBoardInput: null,
      setSort: null,
      setPriorities: null,
    };

    function Host() {
      const [viewMode, setViewMode] = useState<ProjectSavedViewMode>('board');
      const [priorityFilters, setPriorityFilters] = useState<ProjectTaskPriority[]>([]);
      const [issueTypeFilters, setIssueTypeFilters] = useState<ProjectTaskIssueType[]>([]);
      const [labelFilters, setLabelFilters] = useState<string[]>([]);
      const [sort, setSort] = useState<ProjectSavedViewSort | null>(null);

      controls.setSort = setSort;
      controls.setPriorities = setPriorityFilters;

      const filters = buildProjectSavedViewFilters({
        priorityFilters,
        issueTypeFilters,
        labelFilters,
        milestoneFilter: '',
        cycleFilter: { mode: 'all' },
        positionId: '',
        includeCancelled: false,
        filters: { v: 1, all: [] },
      });

      controls.latestBoardInput = buildProjectBoardInput({
        projectId: PROJECT_ID,
        positionId: '',
        includeCancelled: false,
        cycleFilter: { mode: 'all' },
        priorityFilters,
        issueTypeFilters,
        labelFilters,
        milestoneFilter: '',
        filters: { v: 1, all: [] },
        sort,
      });

      const handleApply = (next: ProjectSavedViewState) => {
        setViewMode(next.viewMode);
        setPriorityFilters(resolveSavedViewPriorities(next.filters));
        setIssueTypeFilters(resolveSavedViewIssueTypes(next.filters));
        setLabelFilters([...(next.filters.labelIds ?? [])]);
        setSort(next.sort);
      };

      return (
        <QueryClientProvider client={testState.queryClient}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <ProjectSavedViewsBar
              slug="demo-org"
              projectId={PROJECT_ID}
              viewMode={viewMode}
              filters={filters}
              sort={sort}
              onApply={handleApply}
            />
          </IntlProvider>
        </QueryClientProvider>
      );
    }

    await act(async () => {
      root.render(<Host />);
    });

    // 1. Apply the multi-value saved view -> board input receives all priorities & issueTypes, and dirty remains false.
    const multiTab = container.querySelector(`[data-testid="project-saved-view-${VIEW_MULTI_ID}"]`)!;
    expect(multiTab).not.toBeNull();
    await act(async () => {
      multiTab.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(controls.latestBoardInput).toEqual({
      projectId: PROJECT_ID,
      priority: ['urgent', 'high'],
      issueType: ['bug', 'feature'],
      labelIds: [LABEL_ID],
    });
    expect(container.querySelector('[data-testid="project-saved-view-update"]')).toBeNull();

    // 2. Change sort only and click Update -> multi-value priorities & issueTypes are preserved on save!
    await act(async () => {
      controls.setSort?.({ field: 'priority', dir: 'desc' });
    });
    const updateBtn = container.querySelector('[data-testid="project-saved-view-update"]')!;
    expect(updateBtn).not.toBeNull();

    await act(async () => {
      updateBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(testState.saveCalls).toHaveLength(1);
    expect(testState.saveCalls[0]).toMatchObject({
      viewId: VIEW_MULTI_ID,
      projectId: PROJECT_ID,
      viewMode: 'board',
      filters: {
        priorities: ['high', 'urgent'],
        issueTypes: ['bug', 'feature'],
        labelIds: [LABEL_ID],
      },
      sort: { field: 'priority', dir: 'desc' },
    });

    // 3. Apply a legacy single-value saved view -> loads cleanly without spurious dirty state.
    const singleTab = container.querySelector(`[data-testid="project-saved-view-${VIEW_SINGLE_ID}"]`)!;
    expect(singleTab).not.toBeNull();
    await act(async () => {
      singleTab.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(controls.latestBoardInput).toEqual({
      projectId: PROJECT_ID,
      priority: ['medium'],
      issueType: ['improvement'],
    });
    expect(container.querySelector('[data-testid="project-saved-view-update"]')).toBeNull();

    // 4. Add a second priority onto the single-value view -> dirty triggers Update with array `priorities`.
    await act(async () => {
      controls.setPriorities?.(['medium', 'urgent']);
    });
    const updateSingleBtn = container.querySelector('[data-testid="project-saved-view-update"]')!;
    expect(updateSingleBtn).not.toBeNull();
    await act(async () => {
      updateSingleBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(testState.saveCalls).toHaveLength(2);
    expect(testState.saveCalls[1]).toMatchObject({
      viewId: VIEW_SINGLE_ID,
      filters: {
        priorities: ['medium', 'urgent'],
        issueType: 'improvement',
      },
    });
  });
});
