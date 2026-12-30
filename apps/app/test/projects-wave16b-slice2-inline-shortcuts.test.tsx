// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Wave 16B Slice 2 (#13849): InlineStatusEditor, InlineTitleEditor,
// subtask progressbar on cards, and a/p/s single-key metadata shortcuts with IME safety.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectColumn, ProjectSeat, ProjectTaskCard } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  DEFAULT_PROJECT_DISPLAY_PREFS,
  type ProjectDisplayPrefs,
} from '../src/lib/project-display-prefs.ts';
import {
  resolveProjectBoardShortcutAction,
  type ShortcutTargetLike,
} from '../src/lib/project-board-shortcuts.ts';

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

const { InlineStatusEditor, InlineTitleEditor } = await import(
  '../src/components/project-inline-meta-editors.tsx'
);
const { ProjectBoardView } = await import('../src/components/project-board.tsx');
const { ProjectShortcutsDialog } = await import('../src/components/project-shortcuts-dialog.tsx');

const qc = new QueryClient();
const PROJECT_ID = '00000000-0000-4000-8000-000000000001';

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const SEAT_DEV: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000011',
  title: 'Product Designer',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u-1', displayName: 'An', email: 'an@example.com' },
};

const CUSTOM_COLUMN: ProjectColumn = {
  id: '00000000-0000-4000-8000-000000000301',
  projectId: PROJECT_ID,
  name: 'QA Review',
  taskStatus: 'in_review',
  color: 'primary',
  wipLimit: null,
  sortKey: 'a1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function sampleTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    title: 'Ship Wave 16B Slice 2',
    description: null,
    status: 'in_progress',
    columnId: null,
    assigneePositionId: SEAT_DEV.id,
    due: null,
    startOn: null,
    tainted: false,
    checkedOut: false,
    commentCount: 0,
    checklist: [],
    priority: 'medium',
    issueType: 'task',
    milestoneId: null,
    milestoneName: null,
    labels: [],
    cycleId: null,
    storyPoints: null,
    taskKey: 'LUD-202',
    parentTaskId: null,
    subIssueCount: 4,
    subIssueDoneCount: 2,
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

function mockTarget(overrides: Partial<ShortcutTargetLike> = {}): ShortcutTargetLike {
  return {
    tagName: 'DIV',
    isContentEditable: false,
    getAttribute: () => null,
    closest: () => null,
    ...overrides,
  };
}

describe('Wave 16B Slice 2: a/p/s single-key shortcuts (#13849)', () => {
  it('resolves a/p/s actions and guards IME composition, modifiers, inputs, and dialogs', () => {
    const body = mockTarget({ tagName: 'BODY' });
    expect(resolveProjectBoardShortcutAction({ key: 'a', target: body })).toBe('assign_task');
    expect(resolveProjectBoardShortcutAction({ key: 'p', target: body })).toBe('set_priority');
    expect(resolveProjectBoardShortcutAction({ key: 's', target: body })).toBe('set_status');

    for (const key of ['a', 'p', 's'] as const) {
      expect(resolveProjectBoardShortcutAction({ key, isComposing: true, target: body })).toBeNull();
      expect(resolveProjectBoardShortcutAction({ key, nativeEvent: { isComposing: true }, target: body })).toBeNull();
      expect(resolveProjectBoardShortcutAction({ key, keyCode: 229, target: body })).toBeNull();
      expect(resolveProjectBoardShortcutAction({ key, metaKey: true, target: body })).toBeNull();
      expect(resolveProjectBoardShortcutAction({ key, ctrlKey: true, target: body })).toBeNull();
      expect(resolveProjectBoardShortcutAction({ key, altKey: true, target: body })).toBeNull();
      expect(resolveProjectBoardShortcutAction({ key, shiftKey: true, target: body })).toBeNull();
      expect(resolveProjectBoardShortcutAction({ key, target: mockTarget({ tagName: 'INPUT' }) })).toBeNull();
      expect(resolveProjectBoardShortcutAction({ key, target: mockTarget({ tagName: 'TEXTAREA' }) })).toBeNull();
      expect(resolveProjectBoardShortcutAction({ key, target: mockTarget({ isContentEditable: true }) })).toBeNull();
      expect(
        resolveProjectBoardShortcutAction({
          key,
          target: mockTarget({
            tagName: 'BUTTON',
            closest: (sel) => (sel.includes('task-inline-title-form') ? {} : null),
          }),
        }),
      ).toBeNull();
      expect(resolveProjectBoardShortcutAction({ key, target: body }, { hasOpenOverlay: true })).toBeNull();
    }
    expect(resolveProjectBoardShortcutAction({ key: 'Process', target: body })).toBeNull();
    expect(resolveProjectBoardShortcutAction({ key: 'Dead', target: body })).toBeNull();
  });

  it('renders a/p/s shortcuts legend entries in EN and VI without throwing', () => {
    const enHtml = renderToStaticMarkup(wrap('en', <ProjectShortcutsDialog open onOpenChange={() => undefined} />));
    const viHtml = renderToStaticMarkup(wrap('vi', <ProjectShortcutsDialog open onOpenChange={() => undefined} />));
    expect(typeof enHtml).toBe('string');
    expect(typeof viHtml).toBe('string');

    const enShortcuts = (catalog('en') as { projects: { shortcuts: Record<string, string> } }).projects.shortcuts;
    const viShortcuts = (catalog('vi') as { projects: { shortcuts: Record<string, string> } }).projects.shortcuts;
    for (const key of ['assignTask', 'setPriority', 'setStatus'] as const) {
      expect(enShortcuts[key]?.length).toBeGreaterThan(0);
      expect(viShortcuts[key]?.length).toBeGreaterThan(0);
    }
  });
});

describe('Wave 16B Slice 2: InlineStatusEditor & InlineTitleEditor SSR (#13849)', () => {
  it('renders editable InlineStatusEditor button on card with >=44px mobile target and static badge when read-only or checkedOut', () => {
    const task = sampleTask();
    const editableHtml = renderToStaticMarkup(
      wrap('en', <InlineStatusEditor task={task} canEdit variant="card" onMoveStatus={() => undefined} />),
    );
    expect(editableHtml).toContain('<button');
    expect(editableHtml).toContain('data-testid="task-status-badge"');
    expect(editableHtml).toContain('data-inline-editor="status"');
    expect(editableHtml).toContain('data-status="in_progress"');
    expect(editableHtml).toContain('min-h-11');
    expect(editableHtml).toContain('md:min-h-6');

    const customColHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <InlineStatusEditor
          task={sampleTask({ status: 'in_review', columnId: CUSTOM_COLUMN.id })}
          customColumns={[CUSTOM_COLUMN]}
          canEdit
          variant="card"
          onMoveStatus={() => undefined}
          onMoveColumn={() => undefined}
        />,
      ),
    );
    expect(customColHtml).toContain('QA Review');
    expect(customColHtml).toContain('data-inline-editor="status"');

    const readOnlyHtml = renderToStaticMarkup(
      wrap('en', <InlineStatusEditor task={task} canEdit={false} variant="card" onMoveStatus={() => undefined} />),
    );
    expect(readOnlyHtml).not.toContain('<button');
    expect(readOnlyHtml).toContain('data-testid="task-status-badge"');

    const checkedOutHtml = renderToStaticMarkup(
      wrap(
        'en',
        <InlineStatusEditor
          task={sampleTask({ checkedOut: true })}
          canEdit
          variant="card"
          onMoveStatus={() => undefined}
        />,
      ),
    );
    expect(checkedOutHtml).not.toContain('<button');
    expect(checkedOutHtml).toContain('data-testid="task-status-badge"');
  });

  it('renders InlineStatusEditor dot variant for list rows with >=44px mobile touch target', () => {
    const dotHtml = renderToStaticMarkup(
      wrap('vi', <InlineStatusEditor task={sampleTask()} canEdit variant="dot" onMoveStatus={() => undefined} />),
    );
    expect(dotHtml).toContain('data-testid="list-row-status-trigger"');
    expect(dotHtml).toContain('data-inline-editor="status"');
    expect(dotHtml).toContain('size-11');
    expect(dotHtml).toContain('md:size-6');

    const lockedDotHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <InlineStatusEditor
          task={sampleTask({ checkedOut: true })}
          canEdit
          variant="dot"
          onMoveStatus={() => undefined}
        />,
      ),
    );
    expect(lockedDotHtml).toContain('disabled=""');
  });

  it('renders InlineTitleEditor link when closed and accessible 44px mobile form when editing', () => {
    const task = sampleTask();
    const linkHtml = renderToStaticMarkup(
      wrap(
        'en',
        <InlineTitleEditor
          slug="demo-org"
          projectId={PROJECT_ID}
          task={task}
          canEdit
          variant="card"
          editing={false}
          onEditingChange={() => undefined}
          linkClassName="block w-full break-words"
        />,
      ),
    );
    expect(linkHtml).toContain('data-testid="task-card-title"');
    expect(linkHtml).toContain('block w-full break-words');
    expect(linkHtml).not.toContain('data-testid="task-inline-title-form"');

    const editingHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <InlineTitleEditor
          slug="demo-org"
          projectId={PROJECT_ID}
          task={task}
          canEdit
          variant="card"
          editing
          onEditingChange={() => undefined}
        />,
      ),
    );
    expect(editingHtml).toContain('data-testid="task-inline-title-form"');
    expect(editingHtml).toContain('data-testid="task-inline-title-input"');
    expect(editingHtml).toContain('data-testid="task-inline-title-save"');
    expect(editingHtml).toContain('data-testid="task-inline-title-cancel"');
    expect(editingHtml).toContain('h-11');
    expect(editingHtml).toContain('min-h-11');

    const readOnlyEditingHtml = renderToStaticMarkup(
      wrap(
        'en',
        <InlineTitleEditor
          slug="demo-org"
          projectId={PROJECT_ID}
          task={sampleTask({ checkedOut: true })}
          canEdit
          variant="card"
          editing
          onEditingChange={() => undefined}
        />,
      ),
    );
    expect(readOnlyEditingHtml).not.toContain('data-testid="task-inline-title-form"');
  });
});

describe('Wave 16B Slice 2: Card & List integration + sub-issue progressbar (#13849)', () => {
  it('renders inline status/assignee/priority editor markers, rename button, and accessible sub-issue progressbar', () => {
    const task = sampleTask({ subIssueCount: 4, subIssueDoneCount: 3 });
    const boardHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="board"
          tasks={[task]}
          seats={[SEAT_DEV]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(boardHtml).toContain('data-inline-editor="status"');
    expect(boardHtml).toContain('data-inline-editor="assignee"');
    expect(boardHtml).toContain('data-inline-editor="priority"');
    expect(boardHtml).toContain('data-testid="task-inline-rename-btn"');
    expect(boardHtml).toContain('data-testid="task-sub-issues-badge"');
    expect(boardHtml).toContain('data-testid="task-sub-issues-progress"');
    expect(boardHtml).toContain('role="progressbar"');
    expect(boardHtml).toContain('aria-valuemin="0"');
    expect(boardHtml).toContain('aria-valuemax="4"');
    expect(boardHtml).toContain('aria-valuenow="3"');
    expect(boardHtml).toContain('width:75%');

    const listHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="list"
          tasks={[sampleTask({ subIssueCount: 2, subIssueDoneCount: 2 })]}
          seats={[SEAT_DEV]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(listHtml).toContain('data-testid="list-row-status-trigger"');
    expect(listHtml).toContain('data-inline-editor="status"');
    expect(listHtml).toContain('data-testid="task-inline-rename-btn"');
    expect(listHtml).toContain('role="progressbar"');
    expect(listHtml).toContain('aria-valuenow="2"');
    expect(listHtml).toContain('aria-valuemax="2"');
    expect(listHtml).toContain('bg-success');
  });

  it('clamps over-count progressbar values and hides progressbar when sub-issues are zero or hidden', () => {
    const overDoneHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="board"
          tasks={[sampleTask({ subIssueCount: 2, subIssueDoneCount: 5 })]}
          seats={[SEAT_DEV]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(overDoneHtml).toContain('aria-valuenow="2"');
    expect(overDoneHtml).toContain('aria-label="2 of 2 sub-issues done (100%)"');
    expect(overDoneHtml).toContain('width:100%');

    const noSubIssuesHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="board"
          tasks={[sampleTask({ subIssueCount: 0, subIssueDoneCount: 0 })]}
          seats={[SEAT_DEV]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(noSubIssuesHtml).not.toContain('data-testid="task-sub-issues-progress"');

    const hiddenSubPrefs: ProjectDisplayPrefs = {
      ...DEFAULT_PROJECT_DISPLAY_PREFS,
      showSubIssues: false,
      properties: {
        ...DEFAULT_PROJECT_DISPLAY_PREFS.properties,
        subIssues: false,
      },
    };
    const hiddenHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="board"
          tasks={[sampleTask({ subIssueCount: 3, subIssueDoneCount: 1 })]}
          seats={[SEAT_DEV]}
          displayPrefs={hiddenSubPrefs}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(hiddenHtml).not.toContain('data-testid="task-sub-issues-progress"');
  });
});
