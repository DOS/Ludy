// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for TaskDetailPage / TaskDetailWorkspace 2-column UX (#8819).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const TASK_ID = '20000000-0000-4000-8000-000000000881';
const PROJECT_ID = '10000000-0000-4000-8000-000000000881';
const POS_DESIGN_ID = '30000000-0000-4000-8000-000000000001';
const POS_ENG_ID = '30000000-0000-4000-8000-000000000002';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const authState = vi.hoisted(() => ({ modules: ['kernel', 'projects', 'notes', 'meetings', 'social'] as string[] }));
const mutationCalls = vi.hoisted(() => [] as Array<{ path: string; variables: Record<string, unknown> }>);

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
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.resolve(null);
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async (variables: Record<string, unknown>) => {
              mutationCalls.push({ path: path.join('.'), variables });
              if (path.join('.') === 'tasks.update') {
                return { taskId: TASK_ID, revision: 6 };
              }
              return { ok: true };
            },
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

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: authState.modules }) }));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useParams: () => ({ slug: 'demo-org', id: TASK_ID }),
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
      'data-testid'?: string;
    }) => {
      const href = Object.entries(params ?? {}).reduce((acc, [k, v]) => acc.replace(`$${k}`, v), to);
      return createElement('a', { href, className, 'data-testid': rest['data-testid'] }, children);
    },
  };
});

// Install scoped DOM before loading react-dom/client so React 19 registers input/change handlers cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { TaskDetailPage } = await import('../src/routes/tasks.tsx');

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={queryClientState.current}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function seedTaskDetail(overrides: {
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  task?: Record<string, unknown>;
  comments?: Array<Record<string, unknown>>;
  withProject?: boolean;
  githubEnabled?: boolean;
  subIssues?: Array<Record<string, unknown>>;
  attachments?: Array<Record<string, unknown>>;
  dependencies?: Array<Record<string, unknown>>;
  notes?: Array<Record<string, unknown>>;
  recurrence?: Record<string, unknown> | null;
} = {}) {
  const qc = queryClientState.current;
  qc.clear();
  qc.setQueryData(['org', 'get', {}], {
    role: overrides.role ?? 'owner',
    members: [{ userId: 'u-1', displayName: 'Anh Le', email: 'anh@example.com', role: 'owner' }],
  });
  qc.setQueryData(['chart', 'get', {}], {
    root: [],
    positions: [
      { id: POS_DESIGN_ID, title: 'Thiết kế UI/UX', status: 'active' },
      { id: POS_ENG_ID, title: 'Kỹ sư Frontend', status: 'active' },
    ],
    agents: [],
    killSwitches: [],
  });
  qc.setQueryData(['tasks', 'get', { id: TASK_ID }], {
    task: {
      id: TASK_ID,
      title: 'Thiết kế màn hình chi tiết 2 cột',
      kind: 'human',
      status: 'todo',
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
      revision: 5,
      fence: '0',
      checkedOut: false,
      createdAt: '2026-12-14T08:00:00.000Z',
      ...overrides.task,
    },
    comments: overrides.comments ?? [],
    proposal: null,
  });

  if (overrides.withProject !== false) {
    qc.setQueryData(['projects', 'taskProjects', { taskIds: [TASK_ID] }], [
      { taskId: TASK_ID, project: { id: PROJECT_ID, name: 'DOS.AI' } },
    ]);
    qc.setQueryData(['projects', 'board', { projectId: PROJECT_ID, includeCancelled: true }], {
      project: {
        id: PROJECT_ID,
        name: 'DOS.AI',
        githubEnabled: overrides.githubEnabled === true,
      },
      tasks: [{ id: TASK_ID, title: 'Thiết kế màn hình chi tiết 2 cột', taskKey: 'DOS-14', issueType: 'task' }],
      customFields: [],
    });
    qc.setQueryData(['projects', 'customFields', 'list', { projectId: PROJECT_ID }], { fields: [] });
    qc.setQueryData(['projects', 'listDependencies', { projectId: PROJECT_ID, taskId: TASK_ID }], {
      edges: overrides.dependencies ?? [],
    });
    qc.setQueryData(['projects', 'task', 'listSubIssues', { projectId: PROJECT_ID, taskId: TASK_ID }], {
      parent: null,
      subIssues: overrides.subIssues ?? [],
      subIssueCount: (overrides.subIssues ?? []).length,
      subIssueDoneCount: 0,
    });
    qc.setQueryData(['projects', 'task', 'attachmentsList', { projectId: PROJECT_ID, taskId: TASK_ID }], {
      projectTaskId: 'pt-1',
      attachments: overrides.attachments ?? [],
    });
    if (overrides.recurrence !== undefined) {
      qc.setQueryData(['projects', 'getTaskRecurrence', { taskId: TASK_ID }], overrides.recurrence);
    }
  } else {
    qc.setQueryData(['projects', 'taskProjects', { taskIds: [TASK_ID] }], []);
  }

  qc.setQueryData(['notes', 'panel', { targetType: 'kernel.task', targetId: TASK_ID }], {
    pinned: [],
    latest: overrides.notes ?? [],
    todos: [],
  });
}

beforeEach(() => {
  mutationCalls.length = 0;
  authState.modules = ['kernel', 'projects', 'notes', 'meetings', 'social'];
  queryClientState.current.clear();
});

describe('TaskDetailPage 2-column Linear/Plane UX (#8819)', () => {
  it('renders clean 2-column layout with zero empty boxes, single status selector, and visible comments on an empty task', () => {
    seedTaskDetail();
    const html = renderToStaticMarkup(wrap(<TaskDetailPage />));

    // 2-column layout and clean breadcrumb with project link (no clumsy standalone Edit button)
    expect(html).toContain('data-testid="task-detail-workspace"');
    expect(html).toContain('lg:grid-cols-12');
    expect(html).toContain('lg:col-span-8');
    expect(html).toContain('lg:col-span-4');
    expect(html).toContain('data-testid="task-detail-breadcrumb-project"');
    expect(html).toContain('href="/demo-org/projects/10000000-0000-4000-8000-000000000881"');
    expect(html).toContain('DOS.AI');
    expect(html).toContain('DOS-14');
    expect(html).toContain('data-testid="task-detail-copy-link"');

    // Click-to-edit title & borderless description placeholder (no legacy "Không có mô tả" box)
    expect(html).toContain('data-testid="task-detail-title-trigger"');
    expect(html).toContain('data-testid="task-detail-description-trigger"');
    expect(html).toContain(viMessages.tasks.detail.descriptionPlaceholder);
    expect(html).not.toContain(viMessages.tasks.noDescription);

    // Smart + action strip present, and all empty sections stay 100% hidden
    expect(html).toContain('data-testid="action-pill-checklist"');
    expect(html).toContain('data-testid="action-pill-subissues"');
    expect(html).toContain('data-testid="action-pill-attachments"');
    expect(html).toContain('data-testid="action-pill-dependencies"');
    expect(html).toContain('data-testid="action-pill-notes"');
    expect(html).not.toContain('data-testid="task-checklist-section"');
    expect(html).not.toContain('data-testid="project-sub-issues-section"');
    expect(html).not.toContain('data-testid="project-task-attachments-section"');
    expect(html).not.toContain('data-testid="project-dependencies-section"');
    expect(html).not.toContain(`id="notes-task-${TASK_ID}"`);
    expect(html).not.toContain('data-testid="task-detail-custom-fields"');

    // Comments immediately visible & right rail has single canonical status select + assignee + due
    expect(html).toContain('data-testid="task-detail-comments"');
    expect(html).toContain('Bình luận');
    expect(html).toContain('Chưa có bình luận nào');
    expect(html).toContain('Viết bình luận...');
    expect(html).not.toContain('Trao đổi');
    expect(html).not.toContain('Chưa có trao đổi nào');
    expect(html).not.toContain('Viết trao đổi');
    expect(viMessages.projects.task.commentsCount).toBe('{count} bình luận');
    expect(html).toContain('data-testid="task-detail-properties"');
    expect(html).toContain('data-testid="task-detail-status-select"');
    expect(html).toContain('data-testid="task-detail-assignee-select"');
    expect(html).toContain('data-testid="task-detail-due-input"');
    expect(html).toContain('data-testid="task-detail-rail-project"');
    expect(html).toContain('data-testid="task-detail-dependencies-rail"');
  });

  it('auto-reveals non-empty sections, preserves github/recurrence/comment testids, and respects checkedOut lock', () => {
    seedTaskDetail({
      githubEnabled: true,
      task: {
        checkedOut: true,
        tainted: true,
        checklist: [{ text: 'Kiểm tra contrast', done: true }],
      },
      comments: [
        {
          id: 'c-1',
          authorType: 'user',
          authorId: 'u-1',
          body: 'Đã rà soát bản mẫu',
          tainted: false,
          createdAt: '2026-12-14T09:00:00.000Z',
        },
      ],
      recurrence: {
        projectId: PROJECT_ID,
        taskId: TASK_ID,
        recurrence: { cadence: 'weekly', interval: 1, weekday: 1, timeZone: 'Asia/Ho_Chi_Minh' },
        recurrenceCount: 1,
        recurrenceLastDue: null,
        recurrenceNextAt: '2026-12-21T00:00:00.000Z',
        recurrenceSourceTaskId: null,
      },
    });
    const html = renderToStaticMarkup(wrap(<TaskDetailPage />));

    expect(html).toContain('data-testid="task-checklist-section"');
    expect(html).toContain('data-testid="project-task-github-links"');
    expect(html).toContain('data-testid="task-recurrence-badge"');
    expect(html).toContain('data-testid="comment"');
    expect(html).toContain('Đã rà soát bản mẫu');
    expect(html).toContain('data-testid="task-detail-tainted-alert"');
    expect(html).toContain('data-testid="task-detail-checked-out-alert"');
    // Checked-out task disables click-to-edit triggers
    expect(html).not.toContain('data-testid="task-detail-title-trigger"');
    expect(html).not.toContain('data-testid="task-detail-description-trigger"');
    expect(html).toContain('data-testid="task-detail-title"');
  });

  it('keeps full VI/EN i18n parity for tasks.detail with zero em dashes', () => {
    const viDetail = viMessages.tasks.detail;
    const enDetail = enMessages.tasks.detail;
    expect(Object.keys(viDetail).sort()).toEqual(Object.keys(enDetail).sort());
    for (const [k, v] of Object.entries(viDetail)) {
      expect(v, `vi.tasks.detail.${k}`).not.toContain('\u2014');
      expect(v.trim().length, `vi.tasks.detail.${k}`).toBeGreaterThan(0);
    }
    for (const [k, v] of Object.entries(enDetail)) {
      expect(v, `en.tasks.detail.${k}`).not.toContain('\u2014');
      expect(v.trim().length, `en.tasks.detail.${k}`).toBeGreaterThan(0);
    }
  });
});

describe('TaskDetailWorkspace mounted DOM inline editing & smart + strip (#8819)', () => {
  const domHarness = createScopedDomHarness();
  const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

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

  async function selectOption(node: FakeDomNode, next: string) {
    await act(async () => {
      for (const opt of node.options) {
        opt.selected = opt.value === next;
      }
      node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
  }

  it('supports click-to-edit title, description, assignee, status, and toggling + pills cleanly', async () => {
    seedTaskDetail();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrap(<TaskDetailPage />));
    });

    // 1. Click title trigger -> edit -> submit title form -> mutates tasks.update with expectedRevision=5
    const titleTrigger = container.querySelector('[data-testid="task-detail-title-trigger"]')!;
    expect(titleTrigger).not.toBeNull();
    await act(async () => {
      titleTrigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const titleInput = container.querySelector('[data-testid="task-detail-title-input"]')!;
    expect(titleInput).not.toBeNull();
    await typeValue(titleInput, 'Tiêu đề đã sửa trực tiếp');
    const titleForm = container.querySelector('[data-testid="task-detail-title-form"]')!;
    expect(titleForm).not.toBeNull();
    await act(async () => {
      titleForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(mutationCalls[0]).toMatchObject({
      path: 'tasks.update',
      variables: { id: TASK_ID, title: 'Tiêu đề đã sửa trực tiếp', expectedRevision: 5 },
    });

    // 2. Click description trigger -> type -> click Save -> mutates tasks.update with updated revision=6
    const descTrigger = container.querySelector('[data-testid="task-detail-description-trigger"]')!;
    await act(async () => {
      descTrigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const descInput = container.querySelector('[data-testid="task-detail-description-input"]')!;
    expect(descInput).not.toBeNull();
    await typeValue(descInput, 'Mô tả mới gọn gàng');
    const descSave = container.querySelector('[data-testid="task-detail-description-save"]')!;
    await act(async () => {
      descSave.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(mutationCalls[1]).toMatchObject({
      path: 'tasks.update',
      variables: { id: TASK_ID, description: 'Mô tả mới gọn gàng', expectedRevision: 6 },
    });

    // 3. Change assignee & status inline
    const assigneeSelect = container.querySelector('[data-testid="task-detail-assignee-select"]')!;
    await selectOption(assigneeSelect, POS_ENG_ID);
    expect(mutationCalls[2]).toMatchObject({
      path: 'tasks.update',
      variables: { id: TASK_ID, assigneePositionId: POS_ENG_ID },
    });

    const statusSelect = container.querySelector('[data-testid="task-detail-status-select"]')!;
    await selectOption(statusSelect, 'in_progress');
    expect(mutationCalls[3]).toMatchObject({
      path: 'tasks.setStatus',
      variables: { id: TASK_ID, status: 'in_progress' },
    });

    // 4. Smart + pills reveal empty sections on click and collapse them back when still empty
    expect(container.querySelector('[data-testid="task-checklist-section"]')).toBeNull();
    const checklistPill = container.querySelector('[data-testid="action-pill-checklist"]')!;
    await act(async () => {
      checklistPill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="task-checklist-section"]')).not.toBeNull();
    await act(async () => {
      checklistPill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="task-checklist-section"]')).toBeNull();

    // Clicking + Phụ thuộc reveals dependencies cleanly
    expect(container.querySelector('[data-testid="project-dependencies-section"]')).toBeNull();
    const depPill = container.querySelector('[data-testid="action-pill-dependencies"]')!;
    await act(async () => {
      depPill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="project-dependencies-section"]')).not.toBeNull();

    // Clicking + Việc con reveals sub-issues cleanly
    expect(container.querySelector('[data-testid="project-sub-issues-section"]')).toBeNull();
    const subPill = container.querySelector('[data-testid="action-pill-subissues"]')!;
    await act(async () => {
      subPill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="project-sub-issues-section"]')).not.toBeNull();
  });
});
