// SPDX-License-Identifier: AGPL-3.0-only
// UI and SSR unit tests for Wave 11 Slice 2: Sub-issues, Issue Templates & Isolated Task Attachments (#6340, ADR-0064).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PROJECT_ISSUE_TEMPLATES_MAX,
  PROJECT_TASK_ATTACHMENTS_MAX,
  PROJECT_TASK_ATTACHMENT_MAX_BYTES,
  PROJECT_TASK_SUB_ISSUES_MAX,
  type ProjectIssueTemplate,
  type ProjectLabel,
  type ProjectSeat,
  type ProjectSubIssue,
  type ProjectTaskAttachment,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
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
  return {
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: queryClientState.current,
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

const { ProjectBoardView, arrangeListTasksByHierarchy } = await import('../src/components/project-board.tsx');
const {
  CreateProjectTaskWithTemplateDialog,
  ProjectIssueTemplatesDialog,
  applyIssueTemplateTitle,
} = await import('../src/components/project-issue-templates-dialog.tsx');
const { ProjectSubIssuesPanel, filterLinkableSubIssueCandidates } = await import('../src/components/project-sub-issues.tsx');
const {
  ProjectTaskAttachmentsPanel,
  validateProjectTaskAttachmentFile,
} = await import('../src/components/project-task-attachments.tsx');
const { EditProjectTaskDialog } = await import('../src/components/project-task-dialog.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '10000000-0000-4000-8000-000000000001';

const seats: ProjectSeat[] = [
  {
    id: '50000000-0000-4000-8000-000000000001',
    title: 'Kỹ sư nền tảng',
    status: 'active',
    onProject: true,
    holder: null,
  },
];

const makeLabel = (index: number): ProjectLabel => ({
  id: `30000000-0000-4000-8000-00000000000${index}`,
  projectId: PROJECT_ID,
  name: `Label ${index}`,
  colorToken: 'label-blue',
  description: null,
  taskCount: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
});

const makeTemplate = (index: number, overrides: Partial<ProjectIssueTemplate> = {}): ProjectIssueTemplate => ({
  id: `60000000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}`,
  projectId: PROJECT_ID,
  name: `Bug Report ${index}`,
  issueType: 'bug',
  defaultPriority: 'high',
  defaultLabelIds: [],
  titlePrefix: '[Bug]',
  bodyTemplate: 'Steps to reproduce:',
  sortKey: `0|${String(index).padStart(6, '0')}`,
  createdBy: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const makeCard = (overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard => ({
  id: '20000000-0000-4000-8000-000000000001',
  projectTaskId: '70000000-0000-4000-8000-000000000001',
  title: 'Thiết kế API',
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

const makeSubIssue = (index: number, overrides: Partial<ProjectSubIssue> = {}): ProjectSubIssue => ({
  projectTaskId: `71000000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}`,
  taskId: `21000000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}`,
  projectId: PROJECT_ID,
  parentProjectTaskId: '70000000-0000-4000-8000-000000000001',
  parentTaskId: '20000000-0000-4000-8000-000000000001',
  title: `Việc con ${index}`,
  tainted: false,
  status: index === 1 ? 'done' : 'todo',
  priority: 'medium',
  issueType: 'task',
  taskNumber: index + 10,
  taskKey: `PRJ-${index + 10}`,
  assigneePositionId: null,
  due: null,
  checkedOut: false,
  sortKey: `0|${String(index).padStart(6, '0')}`,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const makeAttachment = (index: number, overrides: Partial<ProjectTaskAttachment> = {}): ProjectTaskAttachment => ({
  id: `80000000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}`,
  projectId: PROJECT_ID,
  projectTaskId: '70000000-0000-4000-8000-000000000001',
  taskId: '20000000-0000-4000-8000-000000000001',
  uploadedBy: null,
  filename: `spec-${index}.pdf`,
  contentType: 'application/pdf',
  sizeBytes: 12_400,
  sha256: 'a'.repeat(64),
  createdAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

describe('Wave 11 Slice 2 pure helpers (#6340)', () => {
  it('switches issue template title prefixes cleanly without duplication', () => {
    const bugTpl = makeTemplate(1, { titlePrefix: '[Bug]' });
    const featTpl = makeTemplate(2, { titlePrefix: '[Feat]' });
    expect(applyIssueTemplateTitle('', bugTpl, null)).toBe('[Bug] ');
    expect(applyIssueTemplateTitle('Fix login crash', bugTpl, null)).toBe('[Bug] Fix login crash');
    expect(applyIssueTemplateTitle('[Bug] Fix login crash', bugTpl, '[Bug]')).toBe('[Bug] Fix login crash');
    expect(applyIssueTemplateTitle('[Bug] Fix login crash', featTpl, '[Bug]')).toBe('[Feat] Fix login crash');
    expect(applyIssueTemplateTitle('[Feat] Fix login crash', null, '[Feat]')).toBe('Fix login crash');
  });

  it('arranges list tasks cleanly across grouped, all, and hide hierarchy modes', () => {
    const parent = makeCard({ id: 'parent-1', subIssueCount: 1 });
    const sibling = makeCard({ id: 'top-2' });
    const child = makeCard({ id: 'child-1', parentTaskId: 'parent-1' });
    const orphanChild = makeCard({ id: 'orphan-1', parentTaskId: 'missing-parent' });
    const list = [parent, sibling, child, orphanChild];

    const grouped = arrangeListTasksByHierarchy(list, 'grouped');
    expect(grouped.map((r) => [r.task.id, r.isChildRow])).toEqual([
      ['parent-1', false],
      ['child-1', true],
      ['top-2', false],
      ['orphan-1', true],
    ]);

    const flat = arrangeListTasksByHierarchy(list, 'all');
    expect(flat.map((r) => r.task.id)).toEqual(['parent-1', 'sibling'.replace('sibling', 'top-2'), 'child-1', 'orphan-1']);

    const hidden = arrangeListTasksByHierarchy(list, 'hide');
    expect(hidden.map((r) => r.task.id)).toEqual(['parent-1', 'top-2']);
  });

  it('validates attachment file sizes against empty and 25 MiB bounds', () => {
    expect(validateProjectTaskAttachmentFile(new File([], 'empty.txt'))).not.toBeNull();
    const oversized = { size: PROJECT_TASK_ATTACHMENT_MAX_BYTES + 1, name: 'big.bin' } as File;
    expect(validateProjectTaskAttachmentFile(oversized)).not.toBeNull();
    expect(validateProjectTaskAttachmentFile(new File([new Uint8Array([1, 2, 3])], 'ok.png', { type: 'image/png' }))).toBeNull();
  });

  it('filters linkable sub-issue candidates to top-level tasks without children or parents', () => {
    const selfTask = makeCard({ id: 'task-self' });
    const validTop = makeCard({ id: 'task-valid' });
    const validExplicitNull = makeCard({ id: 'task-null-parent', parentTaskId: null, parentProjectTaskId: null });
    const alreadySub = makeCard({ id: 'task-child', parentTaskId: 'other-parent' });
    const hasKids = makeCard({ id: 'task-parent', subIssueCount: 2 });
    const alreadyLinked = makeCard({ id: 'task-linked' });
    const cancelled = makeCard({ id: 'task-cancelled', status: 'cancelled' });

    const candidates = filterLinkableSubIssueCandidates(
      [selfTask, validTop, validExplicitNull, alreadySub, hasKids, alreadyLinked, cancelled],
      'task-self',
      [makeSubIssue(1, { taskId: 'task-linked' })],
    );
    expect(candidates.map((c) => c.id)).toEqual(['task-valid', 'task-null-parent']);
  });
});

describe('Wave 11 Slice 2 UI & SSR (#6340)', () => {
  it('renders zero sub-issue/attachment/parent badges on default cards and badges when populated', () => {
    const defaultTask = makeCard();
    const richParent = makeCard({
      id: 'parent-rich',
      subIssueCount: 3,
      subIssueDoneCount: 1,
      attachmentCount: 2,
    });
    const childCard = makeCard({
      id: 'child-card',
      parentTaskId: 'parent-rich',
    });

    for (const locale of ['vi', 'en'] as const) {
      const plainHtml = renderToStaticMarkup(
        wrap(
          locale,
          <ProjectBoardView
            slug="demo-org"
            view="board"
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
      expect(plainHtml).not.toContain('data-testid="task-sub-issues-badge"');
      expect(plainHtml).not.toContain('data-testid="task-attachments-badge"');
      expect(plainHtml).not.toContain('data-testid="task-parent-ref-badge"');
      expect(plainHtml).not.toContain('data-testid="list-sub-issues-mode-select"');

      const groupedListHtml = renderToStaticMarkup(
        wrap(
          locale,
          <ProjectBoardView
            slug="demo-org"
            view="list"
            tasks={[richParent, childCard]}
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
      expect(groupedListHtml).toContain('data-testid="list-sub-issues-mode-select"');
      expect(groupedListHtml).toContain('data-testid="task-sub-issues-badge"');
      expect(groupedListHtml).toContain('data-testid="task-attachments-badge"');
      expect(groupedListHtml).toContain('data-testid="list-sub-issue-row"');
      expect(groupedListHtml).toContain('data-testid="task-parent-ref-badge"');

      const hiddenListHtml = renderToStaticMarkup(
        wrap(
          locale,
          <ProjectBoardView
            slug="demo-org"
            view="list"
            defaultSubIssueListMode="hide"
            tasks={[richParent, childCard]}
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
      expect(hiddenListHtml).toContain('data-task-id="parent-rich"');
      expect(hiddenListHtml).not.toContain('data-task-id="child-card"');
    }
  });

  it('renders ProjectSubIssuesPanel cleanly for parent, child (1-level cap), and 100-item limit states', () => {
    const parentHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSubIssuesPanel
          slug="demo-org"
          taskId="20000000-0000-4000-8000-000000000001"
          parent={null}
          subIssues={[makeSubIssue(1), makeSubIssue(2)]}
          subIssueCount={2}
          subIssueDoneCount={1}
          projectTasks={[makeCard({ id: '90000000-0000-4000-8000-000000000009', title: 'Ứng viên top-level' })]}
          canWrite
          onCreateSubIssue={() => undefined}
          onSetParent={() => undefined}
          onToggleSubIssueStatus={() => undefined}
        />,
      ),
    );
    expect(parentHtml).toContain('data-testid="sub-issues-progress-badge"');
    expect(parentHtml).toContain('1/2 xong');
    expect(parentHtml).toContain('role="progressbar"');
    expect(parentHtml).toContain('data-testid="sub-issue-quick-add-form"');
    expect(parentHtml).toContain('data-testid="sub-issue-link-form"');

    const childHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectSubIssuesPanel
          slug="demo-org"
          taskId="21000000-0000-4000-8000-000000000002"
          parent={{
            projectTaskId: '70000000-0000-4000-8000-000000000001',
            taskId: '20000000-0000-4000-8000-000000000001',
            title: 'Parent Epic',
            status: 'in_progress',
            taskNumber: 1,
            taskKey: 'PRJ-1',
          }}
          subIssues={[]}
          subIssueCount={0}
          subIssueDoneCount={0}
          projectTasks={[]}
          canWrite
          onCreateSubIssue={() => undefined}
          onSetParent={() => undefined}
          onToggleSubIssueStatus={() => undefined}
        />,
      ),
    );
    expect(childHtml).toContain('data-testid="sub-issue-parent-banner"');
    expect(childHtml).toContain('data-testid="detach-from-parent-button"');
    expect(childHtml).toContain('data-testid="sub-issue-depth-hint"');
    expect(childHtml).not.toContain('data-testid="sub-issue-quick-add-form"');

    const maxedSubIssues = Array.from({ length: PROJECT_TASK_SUB_ISSUES_MAX }, (_, idx) => makeSubIssue(idx + 1));
    const cappedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSubIssuesPanel
          slug="demo-org"
          taskId="20000000-0000-4000-8000-000000000001"
          parent={null}
          subIssues={maxedSubIssues}
          subIssueCount={PROJECT_TASK_SUB_ISSUES_MAX}
          subIssueDoneCount={1}
          projectTasks={[]}
          canWrite
          onCreateSubIssue={() => undefined}
          onSetParent={() => undefined}
          onToggleSubIssueStatus={() => undefined}
        />,
      ),
    );
    expect(cappedHtml).toContain('tối đa 100 việc con');
    expect(cappedHtml).not.toContain('data-testid="sub-issue-quick-add-form"');
  });

  it('renders ProjectTaskAttachmentsPanel with dropzone, rows, cap-20 notice, and empty read-only hiding', () => {
    const attHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTaskAttachmentsPanel
          attachments={[makeAttachment(1)]}
          canWrite
          onUploadFiles={() => undefined}
          onDownload={() => undefined}
          onDelete={() => undefined}
        />,
      ),
    );
    expect(attHtml).toContain('data-testid="project-task-attachments-section"');
    expect(attHtml).toContain('data-testid="project-attachment-dropzone"');
    expect(attHtml).toContain('spec-1.pdf');

    const maxedAttachments = Array.from({ length: PROJECT_TASK_ATTACHMENTS_MAX }, (_, idx) => makeAttachment(idx + 1));
    const cappedAttHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectTaskAttachmentsPanel
          attachments={maxedAttachments}
          canWrite
          onUploadFiles={() => undefined}
          onDownload={() => undefined}
          onDelete={() => undefined}
        />,
      ),
    );
    expect(cappedAttHtml).toContain('at most 20 attachments');
    expect(cappedAttHtml).not.toContain('data-testid="project-attachment-dropzone"');

    const readOnlyEmptyHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTaskAttachmentsPanel
          attachments={[]}
          canWrite={false}
          onUploadFiles={() => undefined}
          onDownload={() => undefined}
          onDelete={() => undefined}
        />,
      ),
    );
    expect(readOnlyEmptyHtml).toBe('');
  });

  it('renders ProjectIssueTemplatesDialog, CreateProjectTaskWithTemplateDialog, and EditProjectTaskDialog Slice 2 sections', () => {
    const label = makeLabel(1);
    const tpl = makeTemplate(1, { defaultLabelIds: [label.id] });

    const templatesHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectIssueTemplatesDialog
          open
          onOpenChange={() => undefined}
          projectId={PROJECT_ID}
          templates={[tpl]}
          labels={[label]}
          canManage
        />,
      ),
    );
    expect(templatesHtml).toContain('data-testid="project-issue-templates-dialog"');
    expect(templatesHtml).toContain('[Bug]');
    expect(templatesHtml).toContain('data-testid="create-issue-template-form"');

    const maxedTemplates = Array.from({ length: PROJECT_ISSUE_TEMPLATES_MAX }, (_, idx) => makeTemplate(idx + 1));
    const cappedTemplatesHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectIssueTemplatesDialog
          open
          onOpenChange={() => undefined}
          projectId={PROJECT_ID}
          templates={maxedTemplates}
          labels={[]}
          canManage
        />,
      ),
    );
    expect(cappedTemplatesHtml).toContain('at most 20 issue templates');
    expect(cappedTemplatesHtml).not.toContain('data-testid="create-issue-template-submit"');

    const createFromTplHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <CreateProjectTaskWithTemplateDialog
          open
          onOpenChange={() => undefined}
          templates={[tpl]}
          seats={seats}
          labels={[label]}
          milestones={[]}
          creating={false}
          onCreate={() => undefined}
        />,
      ),
    );
    expect(createFromTplHtml).toContain('data-testid="create-task-from-template-dialog"');
    expect(createFromTplHtml).toContain('data-testid="task-template-picker"');
    expect(createFromTplHtml).toContain('Bug Report 1');

    const dialogHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <EditProjectTaskDialog
          slug="demo-org"
          projectId={PROJECT_ID}
          canWrite
          task={makeCard()}
          seats={seats}
          labels={[label]}
          open
          onOpenChange={() => undefined}
        />,
      ),
    );
    expect(dialogHtml).toContain('data-testid="project-sub-issues-section"');
    expect(dialogHtml).toContain('data-testid="project-task-attachments-section"');
  });
});
