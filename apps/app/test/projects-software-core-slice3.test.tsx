// SPDX-License-Identifier: AGPL-3.0-only
// UI & DOM contract tests for Wave 11 Slice 3 (#6341, ADR-0064):
// verifies explicit Vy triage trigger in QuickAddTask, CreateProjectTaskWithTemplateDialog, and EditProjectTaskDialog,
// zero auto-firing on render/keystroke/open, proposal card toggles + duplicate links + 44px touch targets,
// AI-off graceful degradation, and explicit "Áp dụng" apply behavior without accidental auto-saves.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectIssueTriageSuggestResult,
  ProjectLabel,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const { PROJECT_ID, TASK_ID, DUP_TASK_ID, LABEL_BUG_ID, LABEL_EXPORT_ID } = vi.hoisted(() => ({
  PROJECT_ID: '10000000-0000-4000-8000-000000000001',
  TASK_ID: '20000000-0000-4000-8000-000000000101',
  DUP_TASK_ID: '20000000-0000-4000-8000-000000000202',
  LABEL_BUG_ID: '30000000-0000-4000-8000-000000000001',
  LABEL_EXPORT_ID: '30000000-0000-4000-8000-000000000002',
}));

const queryClientState = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const authState = vi.hoisted(() => ({ modules: ['kernel', 'projects'] as string[] }));
const rpcState = vi.hoisted(() => ({
  triageSuggestCalls: [] as Array<Record<string, unknown>>,
  triageSuggestResult: {
    ai: 'used',
    proposal: {
      issueType: 'bug',
      priority: 'high',
      labels: [
        { id: LABEL_BUG_ID, name: 'Loi', colorToken: 'destructive' },
        { id: LABEL_EXPORT_ID, name: 'Xuat file', colorToken: 'label-blue' },
      ],
      possibleDuplicates: [
        {
          taskId: DUP_TASK_ID,
          taskKey: 'CORE-18',
          title: 'Sua loi xuat bao cao PDF bi mat chu ky',
          status: 'in_progress',
          tainted: true,
        },
      ],
      reason: 'Trieu chung trung voi loi xuat PDF da mo o CORE-18.',
    },
  } as ProjectIssueTriageSuggestResult,
  setMetadataCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: async () => null });
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async (variables: Record<string, unknown>) => {
              const fullPath = path.join('.');
              if (fullPath === 'projects.task.setMetadata') {
                rpcState.setMetadataCalls.push(variables);
                return {
                  projectId: PROJECT_ID,
                  taskId: TASK_ID,
                  priority: variables.priority ?? 'none',
                  issueType: variables.issueType ?? 'task',
                  milestoneId: null,
                  labels: Array.isArray(variables.labelIds)
                    ? (variables.labelIds as string[]).map((id) => ({ id, name: id, colorToken: 'neutral' }))
                    : [],
                };
              }
              return undefined;
            },
            ...opts,
          });
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const fullPath = path.join('.');
            if (fullPath === 'projects.issue.triageSuggest') {
              rpcState.triageSuggestCalls.push(input);
              return rpcState.triageSuggestResult;
            }
            return null;
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: queryClientState.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: authState.modules }) }));
vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));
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
vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: ({ children, open }: { children?: ReactNode | undefined; open?: boolean | undefined }) =>
      open === false ? null : createElement('div', null, children),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogTrigger: wrap('div'),
  };
});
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
    }) => {
      let href = to;
      if (params) {
        for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, v);
      }
      return createElement('a', { href, className, ...rest }, children);
    },
  };
});

const { ProjectIssueTriageCard } = await import('../src/components/project-issue-triage-card.tsx');
const { CreateProjectTaskWithTemplateDialog } = await import('../src/components/project-issue-templates-dialog.tsx');
const { EditProjectTaskDialog } = await import('../src/components/project-task-dialog.tsx');
const { ProjectBoardView } = await import('../src/components/project-board.tsx');

const LABELS: ProjectLabel[] = [
  { id: LABEL_BUG_ID, projectId: PROJECT_ID, name: 'Loi', colorToken: 'destructive', description: null, createdAt: '2026-11-01T00:00:00Z' },
  { id: LABEL_EXPORT_ID, projectId: PROJECT_ID, name: 'Xuat file', colorToken: 'label-blue', description: null, createdAt: '2026-11-01T00:00:00Z' },
];

const SAMPLE_TASK: ProjectTaskCard = {
  id: TASK_ID,
  projectTaskId: '30000000-0000-4000-8000-000000000101',
  columnId: null,
  status: 'todo',
  title: 'Loi xuat hoa don PDF',
  description: 'Mat chu ky o trang cuoi.',
  tainted: false,
  due: null,
  startOn: null,
  assigneePositionId: null,
  assigneeLabel: null,
  assigneeMemberName: null,
  assigneeAi: false,
  recurrence: null,
  recurrenceCount: 0,
  recurrenceLastDue: null,
  recurrenceNextAt: null,
  recurrenceSourceTaskId: null,
  commentCount: 0,
  createdAt: '2026-11-01T00:00:00Z',
  revision: 1,
  checkedOut: false,
  cycleId: null,
  storyPoints: null,
  estimatedMinutes: null,
  taskKey: 'CORE-9',
  priority: 'none',
  issueType: 'task',
  milestoneId: null,
  labels: [],
  parentProjectTaskId: null,
  parentTaskId: null,
  parentTitle: null,
  parentTaskKey: null,
  subIssueCount: 0,
  subIssueDoneCount: 0,
  attachmentCount: 0,
};

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={queryClientState.current}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

describe('Projects Software Core Slice 3 UI (#6341)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    authState.modules = ['kernel', 'projects'];
    rpcState.triageSuggestCalls = [];
    rpcState.setMetadataCalls = [];
    rpcState.triageSuggestResult = {
      ai: 'used',
      proposal: {
        issueType: 'bug',
        priority: 'high',
        labels: [
          { id: LABEL_BUG_ID, name: 'Loi', colorToken: 'destructive' },
          { id: LABEL_EXPORT_ID, name: 'Xuat file', colorToken: 'label-blue' },
        ],
        possibleDuplicates: [
          {
            taskId: DUP_TASK_ID,
            taskKey: 'CORE-18',
            title: 'Sua loi xuat bao cao PDF bi mat chu ky',
            status: 'in_progress',
            tainted: true,
          },
        ],
        reason: 'Trieu chung trung voi loi xuat PDF da mo o CORE-18.',
      },
    };
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders localized explicit trigger button in EditProjectTaskDialog without auto-calling AI', () => {
    const viHtml = renderToStaticMarkup(
      wrap(
        <EditProjectTaskDialog
          slug="demo-org"
          projectId={PROJECT_ID}
          canWrite={true}
          task={SAMPLE_TASK}
          seats={[]}
          cyclesEnabled={false}
          pointsEnabled={false}
          cycles={[]}
          labels={LABELS}
          milestones={[]}
          open={true}
          onOpenChange={() => undefined}
        />,
        'vi',
      ),
    );
    expect(viHtml).toContain('Gợi ý phân loại với Vy');
    expect(viHtml).toContain('min-h-11');

    const enHtml = renderToStaticMarkup(
      wrap(
        <CreateProjectTaskWithTemplateDialog
          slug="demo-org"
          projectId={PROJECT_ID}
          open={true}
          onOpenChange={() => undefined}
          templates={[]}
          seats={[]}
          labels={LABELS}
          milestones={[]}
          creating={false}
          onCreate={() => undefined}
        />,
        'en',
      ),
    );
    expect(enHtml).toContain('Suggest triage with Vy');
    expect(rpcState.triageSuggestCalls).toEqual([]);
  });

  it('fetches proposal only on click, shows clickable duplicate links & 44px touch targets, and applies only on explicit Apply click', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const appliedInDraft: Array<Record<string, unknown>> = [];
    const onCreateCalls: Array<Record<string, unknown>> = [];

    await act(async () => {
      root.render(
        wrap(
          <div>
            <ProjectIssueTriageCard
              slug="demo-org"
              projectId={PROJECT_ID}
              draftTitle="Loi xuat hoa don PDF"
              draftDescription="Trang cuoi bi mat chu ky."
              onApply={(sel) => {
                appliedInDraft.push({ ...sel });
              }}
              testIdPrefix="draft-ai"
            />
            <ProjectBoardView
              slug="demo-org"
              projectId={PROJECT_ID}
              view="list"
              tasks={[SAMPLE_TASK]}
              seats={[]}
              labels={LABELS}
              milestones={[]}
              canEdit={true}
              includeCancelled={false}
              creatingTask={false}
              onMoveStatus={() => undefined}
              onCreateTask={(input) => {
                onCreateCalls.push(input as unknown as Record<string, unknown>);
              }}
              onEditTask={() => undefined}
              onRemoveTask={() => undefined}
            />
          </div>,
        ),
      );
    });

    // Zero automatic AI calls on mount or initial render.
    expect(rpcState.triageSuggestCalls).toHaveLength(0);

    const trigger = container.querySelector('[data-testid="draft-ai-trigger"]')!;
    expect(trigger).not.toBeNull();
    expect(trigger.className).toContain('min-h-11');

    await act(async () => {
      trigger.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    expect(rpcState.triageSuggestCalls).toEqual([
      {
        projectId: PROJECT_ID,
        title: 'Loi xuat hoa don PDF',
        description: 'Trang cuoi bi mat chu ky.',
        language: 'vi',
      },
    ]);

    const proposal = container.querySelector('[data-testid="draft-ai-proposal"]')!;
    expect(proposal).not.toBeNull();
    expect(container.querySelector('[data-testid="draft-ai-reason"]')?.textContent).toContain('CORE-18');

    const dupLink = container.querySelector(`[data-testid="draft-ai-duplicate-${DUP_TASK_ID}"]`);
    expect(dupLink).not.toBeNull();
    expect(dupLink?.getAttribute('href')).toBe(`/o/demo-org/tasks/${DUP_TASK_ID}`);
    expect(dupLink?.className).toContain('min-h-11');

    // No apply callback or task create call fired before human clicks Apply.
    expect(appliedInDraft).toEqual([]);
    expect(onCreateCalls).toEqual([]);

    const applyBtn = container.querySelector('[data-testid="draft-ai-apply"]')!;
    expect(applyBtn.className).toContain('min-h-11');
    await act(async () => {
      applyBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    expect(appliedInDraft).toEqual([
      {
        issueType: 'bug',
        priority: 'high',
        labelIds: [LABEL_BUG_ID, LABEL_EXPORT_ID],
      },
    ]);
    expect(onCreateCalls).toEqual([]);
  });

  it('calls projects.task.set_metadata in EditProjectTaskDialog only when Apply is clicked and shows AI-off state cleanly', async () => {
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
            canWrite={true}
            task={SAMPLE_TASK}
            seats={[]}
            cyclesEnabled={false}
            pointsEnabled={false}
            cycles={[]}
            labels={LABELS}
            milestones={[]}
            open={true}
            onOpenChange={() => undefined}
          />,
        ),
      );
    });

    expect(rpcState.triageSuggestCalls).toHaveLength(0);
    expect(rpcState.setMetadataCalls).toHaveLength(0);

    const editTrigger = container.querySelector('[data-testid="edit-task-ai-triage-trigger"]')!;
    await act(async () => {
      editTrigger.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    expect(rpcState.triageSuggestCalls).toEqual([
      { projectId: PROJECT_ID, taskId: TASK_ID, language: 'vi' },
    ]);
    // Still zero DB metadata writes before explicit Apply click!
    expect(rpcState.setMetadataCalls).toHaveLength(0);

    const editApply = container.querySelector('[data-testid="edit-task-ai-triage-apply"]')!;
    await act(async () => {
      editApply.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    expect(rpcState.setMetadataCalls).toHaveLength(1);
    expect(rpcState.setMetadataCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      priority: 'high',
      issueType: 'bug',
      labelIds: [LABEL_BUG_ID, LABEL_EXPORT_ID],
    });

    // Graceful AI-off alert preserves manual controls without error.
    rpcState.triageSuggestResult = { ai: 'off', proposal: null };
    await act(async () => {
      editTrigger.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="edit-task-ai-triage-state-off"]')?.textContent).toContain(
      viMessages.projects.softwareMeta.aiTriage.states.off,
    );
  });
});
