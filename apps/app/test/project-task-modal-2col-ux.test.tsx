// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for #8820: 2-column Linear/Plane EditProjectTaskDialog layout,
// sticky properties rail, compact '+' action strip, collapsible empty sections, and VI/EN parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectCustomField,
  ProjectCycle,
  ProjectLabel,
  ProjectMilestone,
  ProjectSeat,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const { PROJECT_ID, TASK_ID } = vi.hoisted(() => ({
  PROJECT_ID: '10000000-0000-4000-8000-000000000010',
  TASK_ID: '20000000-0000-4000-8000-000000000110',
}));

const queryClientState = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

const capturedFormPanels = vi.hoisted(() => ({
  calls: [] as Array<{
    title: string;
    testId?: string | undefined;
    wide?: boolean | undefined;
    contentClassName?: string | undefined;
    bodyClassName?: string | undefined;
    formClassName?: string | undefined;
    fieldsetClassName?: string | undefined;
    formId?: string | undefined;
    hasOnSubmit: boolean;
    hasOutside: boolean;
  }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: async () => null });
        if (prop === 'mutationOptions') return (opts: Record<string, unknown> = {}) => ({ mutationFn: async () => undefined, ...opts });
        if (prop === 'queryKey') return () => path;
        if (prop === 'key') return () => path;
        if (prop === 'call') return async () => null;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: queryClientState.current,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  useAuth: () => ({
    me: { userId: 'u1', orgs: [{ slug: 'demo-org', modules: ['kernel', 'projects'] }] },
    hasModule: () => true,
  }),
  useCurrentOrg: () => ({ id: 'org-1', slug: 'demo-org', role: 'owner', modules: ['kernel', 'projects'] }),
}));

vi.mock('../src/lib/root-assignee.ts', () => ({
  useRootAssigneeLabel: () => 'Chủ sở hữu tổ chức',
}));

vi.mock('../src/lib/my-work.ts', () => ({
  browserTimeZone: () => 'Asia/Ho_Chi_Minh',
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v,
    dateTime: (v: string) => v,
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
    useParams: () => ({ slug: 'demo-org', id: PROJECT_ID }),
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
      [key: string]: unknown;
    }) => {
      let href = to;
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          href = href.replace(`$${k}`, encodeURIComponent(v));
        }
      }
      return createElement('a', { href, className, ...rest }, children);
    },
  };
});

vi.mock('../src/components/form-panel.tsx', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/components/form-panel.tsx')>();
  const { createElement, Fragment } = await import('react');
  return {
    ...original,
    FormPanel: (p: {
      title: string;
      description?: ReactNode;
      testId?: string;
      wide?: boolean;
      contentClassName?: string;
      bodyClassName?: string;
      formClassName?: string;
      fieldsetClassName?: string;
      busy?: boolean;
      noValidate?: boolean;
      formId?: string;
      onSubmit?: (event: unknown) => void;
      outside?: ReactNode;
      footer: ReactNode | ((requestClose: () => void) => ReactNode);
      children: ReactNode;
    }) => {
      capturedFormPanels.calls.push({
        title: p.title,
        testId: p.testId,
        wide: p.wide,
        contentClassName: p.contentClassName,
        bodyClassName: p.bodyClassName,
        formClassName: p.formClassName,
        fieldsetClassName: p.fieldsetClassName,
        formId: p.formId,
        hasOnSubmit: p.onSubmit !== undefined,
        hasOutside: p.outside !== undefined,
      });
      const renderedFooter = typeof p.footer === 'function' ? p.footer(() => undefined) : p.footer;
      return createElement(
        'section',
        { role: 'dialog', 'data-slot': 'sheet-content', 'data-testid': p.testId, className: p.contentClassName },
        createElement('h2', null, p.title),
        p.description ? createElement('p', null, p.description) : null,
        createElement(
          'div',
          { 'data-slot': 'sheet-body', className: p.bodyClassName },
          createElement(
            'form',
            { id: p.formId ?? 'panel-form', className: p.formClassName, noValidate: p.noValidate },
            createElement('fieldset', { disabled: p.busy, className: p.fieldsetClassName }, p.children),
          ),
          p.outside,
        ),
        createElement(Fragment, null, renderedFooter),
      );
    },
  };
});

const { EditProjectTaskDialog } = await import('../src/components/project-task-dialog.tsx');

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={queryClientState.current}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function assertNoNestedForms(html: string): void {
  let depth = 0;
  for (const match of html.matchAll(/<\/?form\b/g)) {
    if (match[0] === '<form') {
      depth += 1;
      expect(depth, 'HTML must never nest <form> inside <form>').toBeLessThanOrEqual(1);
    } else {
      depth = Math.max(0, depth - 1);
    }
  }
  expect(depth).toBe(0);
}

const makeTask = (overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard => ({
  id: TASK_ID,
  projectTaskId: '70000000-0000-4000-8000-000000000010',
  taskKey: 'DOS-14',
  title: 'Code frontend DOS.AI',
  description: null,
  status: 'todo',
  assigneePositionId: null,
  due: null,
  checklist: [],
  tainted: false,
  checkedOut: false,
  commentCount: 0,
  createdAt: '2026-12-10T00:00:00.000Z',
  addedAt: '2026-12-10T00:00:00.000Z',
  ...overrides,
});

const sampleSeats: ProjectSeat[] = [
  {
    id: '30000000-0000-4000-8000-000000000010',
    title: 'Kỹ sư Frontend',
    status: 'active',
    onProject: true,
    holder: { type: 'user', userId: 'u1', displayName: 'Minh Trần', email: 'minh@example.com' },
  },
];

const sampleCycles: ProjectCycle[] = [
  {
    id: '40000000-0000-4000-8000-000000000010',
    projectId: PROJECT_ID,
    number: 1,
    name: 'Tuần 50',
    goal: null,
    status: 'active',
    startsOn: '2026-12-14',
    endsOn: '2026-12-20',
    startedAt: '2026-12-14T00:00:00.000Z',
    completedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    totalTasks: 1,
    openTasks: 1,
    doneTasks: 0,
    cancelledTasks: 0,
    totalPoints: 3,
    donePoints: 0,
  },
];

const sampleLabels: ProjectLabel[] = [
  {
    id: '50000000-0000-4000-8000-000000000010',
    projectId: PROJECT_ID,
    name: 'UI/UX',
    colorToken: 'label-blue',
    description: null,
    taskCount: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
  },
];

const sampleMilestones: ProjectMilestone[] = [
  {
    id: '60000000-0000-4000-8000-000000000010',
    projectId: PROJECT_ID,
    name: 'M1 Ra mắt thử nghiệm',
    description: null,
    targetOn: '2026-12-31',
    status: 'open',
    sortKey: '0001',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    taskCount: 1,
    doneTaskCount: 0,
  },
];

const sampleCustomFields: ProjectCustomField[] = [
  {
    id: '80000000-0000-4000-8000-000000000010',
    projectId: PROJECT_ID,
    key: 'ngan_sach',
    name: 'Ngân sách',
    fieldType: 'money',
    options: null,
    showOnCard: true,
    showInPortal: false,
    position: 0,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
];

describe('EditProjectTaskDialog 2-column Linear/Plane layout (#8820)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    capturedFormPanels.calls = [];
    queryClientState.current.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders wide 2-column layout with properties rail, full-page link, and collapsed empty sections on a fresh task', () => {
    const html = renderToStaticMarkup(
      wrap(
        <EditProjectTaskDialog
          slug="demo-org"
          projectId={PROJECT_ID}
          canWrite
          task={makeTask()}
          seats={sampleSeats}
          cyclesEnabled
          pointsEnabled
          githubEnabled={false}
          cycles={sampleCycles}
          labels={sampleLabels}
          milestones={sampleMilestones}
          customFields={[]}
          open
          onOpenChange={() => undefined}
        />,
        'vi',
      ),
    );

    expect(capturedFormPanels.calls).toHaveLength(1);
    expect(capturedFormPanels.calls[0]).toMatchObject({
      testId: 'edit-project-task-dialog',
      wide: true,
      contentClassName: 'sm:max-w-5xl',
      hasOnSubmit: true,
      hasOutside: true,
    });
    expect(capturedFormPanels.calls[0]?.bodyClassName).toContain('lg:grid-cols-12');

    // Header task key badge and full-page link
    expect(html).toContain('data-testid="edit-task-key-badge"');
    expect(html).toContain('DOS-14');
    expect(html).toContain('data-testid="edit-task-open-full-page"');
    expect(html).toContain(`href="/o/demo-org/tasks/${TASK_ID}"`);
    expect(html).toContain(viMessages.projects.modals.openFullPage);

    // 2-column grid structure (left col-span-8, right col-span-4 properties rail)
    expect(html).toContain('data-testid="edit-task-main-column"');
    expect(html).toContain('lg:col-span-8');
    expect(html).toContain('data-testid="edit-task-properties-rail"');
    expect(html).toContain('lg:col-span-4');
    expect(html).toContain('data-testid="edit-task-status-badge"');
    expect(html).toContain('data-testid="edit-task-priority-select"');
    expect(html).toContain('data-testid="edit-task-issue-type-select"');
    expect(html).toContain('data-testid="edit-task-milestone-select"');
    expect(html).toContain('data-testid="edit-task-estimate-input"');

    // Smart '+' action strip shows compact triggers and hides empty sections cleanly
    expect(html).toContain('data-testid="edit-task-quick-add-strip"');
    expect(html).toContain(viMessages.projects.modals.quickAddChecklist);
    expect(html).toContain(viMessages.projects.modals.quickAddSubIssues);
    expect(html).toContain(viMessages.projects.modals.quickAddAttachments);
    expect(html).toContain(viMessages.projects.modals.quickAddDependencies);
    expect(html).toContain(catalog('vi').projects.modals.quickAddVy);
    expect(html).not.toContain('data-testid="edit-task-toggle-github"');

    // Empty optional sections stay collapsed
    expect(html).not.toContain('data-testid="edit-task-checklist-section"');
    expect(html).not.toContain('data-testid="project-dependencies-section"');
    expect(html).not.toContain('data-testid="edit-task-custom-fields"');
    expect(html).toContain('class="hidden" data-testid="edit-task-sub-issues-wrapper"');
    expect(html).toContain('class="hidden" data-testid="edit-task-attachments-wrapper"');
    expect(html).toMatch(/data-testid="edit-task-vy-section"[^>]*class="hidden"/);

    assertNoNestedForms(html);
  });

  it('auto-expands checklist, Vy assist (initialSection=vy), GitHub links, and custom fields when present', () => {
    const html = renderToStaticMarkup(
      wrap(
        <EditProjectTaskDialog
          slug="demo-org"
          projectId={PROJECT_ID}
          canWrite
          task={makeTask({
            checklist: [
              { text: 'Bước 1', done: true },
              { text: 'Bước 2', done: false },
            ],
            subIssueCount: 2,
            attachmentCount: 1,
            openBlockerCount: 1,
            githubLinkCount: 1,
          })}
          seats={sampleSeats}
          githubEnabled
          customFields={sampleCustomFields}
          initialSection="vy"
          open
          onOpenChange={() => undefined}
        />,
        'vi',
      ),
    );

    expect(html).toContain('data-testid="edit-task-checklist-section"');
    expect(html).toContain('Các bước (1/2)');
    expect(html).toContain('Việc con (2)');
    expect(html).toContain('Đính kèm (1)');
    expect(html).toContain('Phụ thuộc (1)');
    expect(html).toContain('GitHub (1)');
    expect(html).toContain('data-testid="project-dependencies-section"');
    expect(html).toContain('data-testid="edit-task-custom-fields"');
    expect(html).not.toContain('class="hidden" data-testid="edit-task-sub-issues-wrapper"');
    expect(html).not.toContain('class="hidden" data-testid="edit-task-attachments-wrapper"');
    expect(html).not.toMatch(/data-testid="edit-task-vy-section"[^>]*class="hidden"/);

    assertNoNestedForms(html);
  });

  it('expands collapsed optional sections interactively when clicking + strip buttons in mounted DOM', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          <EditProjectTaskDialog
            slug="demo-org"
            projectId={PROJECT_ID}
            canWrite
            task={makeTask()}
            seats={sampleSeats}
            githubEnabled
            open
            onOpenChange={() => undefined}
          />,
          'vi',
        ),
      );
    });

    const checklistToggle = container.querySelector('[data-testid="edit-task-toggle-checklist"]')!;
    const subIssuesToggle = container.querySelector('[data-testid="edit-task-toggle-sub-issues"]')!;
    const attachmentsToggle = container.querySelector('[data-testid="edit-task-toggle-attachments"]')!;
    const depsToggle = container.querySelector('[data-testid="edit-task-toggle-dependencies"]')!;
    const vyToggle = container.querySelector('[data-testid="edit-task-toggle-vy"]')!;
    const githubToggle = container.querySelector('[data-testid="edit-task-toggle-github"]')!;

    for (const btn of [checklistToggle, subIssuesToggle, attachmentsToggle, depsToggle, vyToggle, githubToggle]) {
      expect(btn.getAttribute('aria-expanded')).toBe('false');
      expect(btn.className).toContain('max-md:min-h-11');
    }

    expect(container.querySelector('[data-testid="edit-task-checklist-section"]')).toBeNull();
    expect(container.querySelector('[data-testid="project-dependencies-section"]')).toBeNull();

    await act(async () => {
      checklistToggle.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      subIssuesToggle.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      attachmentsToggle.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      depsToggle.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      vyToggle.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      githubToggle.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    expect(checklistToggle.getAttribute('aria-expanded')).toBe('true');
    expect(subIssuesToggle.getAttribute('aria-expanded')).toBe('true');
    expect(attachmentsToggle.getAttribute('aria-expanded')).toBe('true');
    expect(depsToggle.getAttribute('aria-expanded')).toBe('true');
    expect(vyToggle.getAttribute('aria-expanded')).toBe('true');
    expect(githubToggle.getAttribute('aria-expanded')).toBe('true');

    expect(container.querySelector('[data-testid="edit-task-checklist-section"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="project-dependencies-section"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="edit-task-sub-issues-wrapper"]')?.className).not.toContain('hidden');
    expect(container.querySelector('[data-testid="edit-task-attachments-wrapper"]')?.className).not.toContain('hidden');
    expect(container.querySelector('[data-testid="edit-task-vy-section"]')?.className).not.toContain('hidden');

    // Verify initialSection="vy" starts open and can be toggled closed cleanly.
    await act(async () => {
      root.render(
        wrap(
          <EditProjectTaskDialog
            slug="demo-org"
            projectId={PROJECT_ID}
            canWrite
            task={makeTask()}
            seats={sampleSeats}
            initialSection="vy"
            open
            onOpenChange={() => undefined}
          />,
          'vi',
        ),
      );
    });
    const vyToggleInitial = container.querySelector('[data-testid="edit-task-toggle-vy"]')!;
    expect(vyToggleInitial.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      vyToggleInitial.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(vyToggleInitial.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="edit-task-vy-section"]')?.className).toContain('hidden');
  });

  it('maintains VI/EN i18n parity with zero em dashes for all 2-column modal keys', () => {
    const keys = [
      'openFullPage',
      'propertiesHeading',
      'taskDescPlaceholder',
      'quickAddBarLabel',
      'quickAddChecklist',
      'quickAddChecklistCount',
      'quickAddSubIssues',
      'quickAddSubIssuesCount',
      'quickAddAttachments',
      'quickAddAttachmentsCount',
      'quickAddDependencies',
      'quickAddDependenciesCount',
      'quickAddVy',
      'quickAddGithub',
      'quickAddGithubCount',
    ] as const;

    for (const key of keys) {
      const viVal = viMessages.projects.modals[key];
      const enVal = enMessages.projects.modals[key];
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal).not.toContain('\u2014');
      expect(enVal).not.toContain('\u2014');
    }
  });
});
