// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #13238: unified Teamwork full-width layout, My work header top padding,
// full-width Projects Kanban card titles, and single-plus QuickAddTask trigger.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectSeat, ProjectTaskCard } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { isFullBleedWorkspacePath } from '../src/lib/project-nav-prefs.ts';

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

const { ProjectBoardView } = await import('../src/components/project-board.tsx');

const APP_SRC = join(import.meta.dirname, '..', 'src');

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  const qc = new QueryClient();
  return (
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const SEAT: ProjectSeat = {
  id: '00000000-0000-4000-8000-000000000010',
  title: 'Frontend Engineer',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u1', displayName: 'Minh', email: 'minh@example.com' },
};

function sampleTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    title: 'Code frontend DOS.AI dashboard',
    description: null,
    status: 'todo',
    columnId: null,
    assigneePositionId: SEAT.id,
    due: '2026-12-28T10:00:00.000Z',
    startOn: null,
    tainted: false,
    checkedOut: false,
    commentCount: 0,
    checklist: [],
    priority: 'high',
    issueType: 'feature',
    milestoneId: null,
    milestoneName: null,
    labels: [],
    cycleId: null,
    storyPoints: null,
    taskKey: 'DOS-12',
    parentTaskId: null,
    subIssueCount: 0,
    subIssueDoneCount: 0,
    attachmentCount: 0,
    openBlockerCount: 0,
    blockingCount: 0,
    recurrence: null,
    customFields: [],
    createdAt: '2026-12-27T00:00:00.000Z',
    addedAt: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

const noopBoardProps = {
  slug: 'demo-org',
  projectId: '00000000-0000-4000-8000-000000000001',
  view: 'board' as const,
  seats: [SEAT],
  canEdit: true,
  includeCancelled: false,
  creatingTask: false,
  githubEnabled: true,
  onMoveStatus: () => undefined,
  onCreateTask: () => undefined,
  onEditTask: () => undefined,
  onRemoveTask: () => undefined,
  onReorderTask: () => undefined,
  onQuickVyTask: () => undefined,
  onToggleTaskSelect: () => undefined,
};

describe('Teamwork layout & Kanban card fixes (#13238)', () => {
  it('unifies full-bleed across Teamwork list/workspace routes while keeping detail and non-Teamwork pages capped', () => {
    // Full-bleed Teamwork list/workspace routes
    expect(isFullBleedWorkspacePath('/acme/tasks')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/tasks/')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/acme/tasks')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/projects')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/projects/')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/acme/projects')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/projects/proj-1')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/acme/projects/proj-1')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/my-work')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/notes')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/meetings')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/meetings/')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/acme/meetings')).toBe(true);

    // Detail/reading subpages and unrelated routes stay capped in org-layout
    expect(isFullBleedWorkspacePath('/acme/tasks/task-1')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/tasks/task-1/')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/meetings/meeting-1')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/meetings/record')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/meetings/reel')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/meetings/insights')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/meetings/knowledge')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/meetings/sample')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/tasks-archive')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/projects-archive')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/meetings-archive')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/overview')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/settings')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/accounting')).toBe(false);
  });

  it('applies consistent full-bleed inner padding across My work, Team tasks, Projects, and Meetings', () => {
    const myWorkSrc = readFileSync(join(APP_SRC, 'routes/my-work.tsx'), 'utf8');
    const tasksSrc = readFileSync(join(APP_SRC, 'routes/tasks.tsx'), 'utf8');
    const projectsSrc = readFileSync(join(APP_SRC, 'routes/projects.tsx'), 'utf8');
    const meetingsSrc = readFileSync(join(APP_SRC, 'routes/meetings.tsx'), 'utf8');

    expect(myWorkSrc).toMatch(/space-y-3 px-4 pt-4 pb-6 md:px-6 md:pt-5[\s\S]*?data-testid="my-work-workspace"/);
    expect(myWorkSrc).toContain('md:sticky md:top-0');
    expect(tasksSrc).toContain('className="px-4 pt-4 pb-6 md:px-6 md:pt-5" data-testid="tasks-workspace"');
    expect(projectsSrc).toContain('className="space-y-6 px-4 pt-4 pb-6 md:px-6 md:pt-5" data-testid="projects-workspace"');
    expect(meetingsSrc).toContain(
      'className="meetings-page-root space-y-6 px-4 pt-4 pb-6 md:px-6 md:pt-5 md:pb-24" data-testid="meetings-workspace"',
    );
  });

  it('renders Kanban card utility strip separately above a full-width title link and preserves 44px mobile targets', () => {
    const html = renderToStaticMarkup(
      wrap('en', <ProjectBoardView {...noopBoardProps} tasks={[sampleTask()]} />),
    );

    expect(html).toContain('data-testid="task-card-utility-row"');
    expect(html).toContain('data-testid="task-bulk-select"');
    expect(html).toContain('data-testid="task-github-key"');
    expect(html).toContain('data-testid="card-copy-branch-btn"');
    expect(html).toContain('data-testid="move-task-up"');
    expect(html).toContain('data-testid="move-task-down"');
    expect(html).toContain('data-testid="task-quick-vy-button"');
    expect(html).toContain('data-testid="task-card-menu-trigger"');
    expect(html).toContain('data-testid="task-card-title"');

    // Title renders after the entire utility/action strip in its own full-width block row.
    const menuTriggerIdx = html.indexOf('data-testid="task-card-menu-trigger"');
    const titleIdx = html.indexOf('data-testid="task-card-title"');
    expect(menuTriggerIdx).toBeGreaterThan(-1);
    expect(titleIdx).toBeGreaterThan(menuTriggerIdx);
    const titleTag = html.match(/<a\b[^>]*data-testid="task-card-title"[^>]*>/)?.[0] ?? '';
    expect(titleTag).toMatch(/\bblock w-full break-words\b/);
    const moveUpTag = html.match(/<button\b[^>]*data-testid="move-task-up"[^>]*>/)?.[0] ?? '';
    expect(moveUpTag).toMatch(/\bsize-11\b/);
  });

  it('omits empty utility strip on read-only Kanban cards without task key or branch copy', () => {
    const readOnlyNoKeyHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectBoardView
          {...noopBoardProps}
          canEdit={false}
          githubEnabled={false}
          tasks={[sampleTask({ taskKey: null })]}
        />,
      ),
    );

    expect(readOnlyNoKeyHtml).not.toContain('data-testid="task-card-utility-row"');
    expect(readOnlyNoKeyHtml).toContain('data-testid="task-card-title"');
    const readOnlyTitleTag = readOnlyNoKeyHtml.match(/<a\b[^>]*data-testid="task-card-title"[^>]*>/)?.[0] ?? '';
    expect(readOnlyTitleTag).toMatch(/\bblock w-full break-words\b/);

    const readOnlyWithKeyHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectBoardView
          {...noopBoardProps}
          canEdit={false}
          githubEnabled={true}
          tasks={[sampleTask({ taskKey: 'DOS-12' })]}
        />,
      ),
    );

    expect(readOnlyWithKeyHtml).toContain('data-testid="task-card-utility-row"');
    expect(readOnlyWithKeyHtml).toContain('data-testid="task-github-key"');
    expect(readOnlyWithKeyHtml).not.toContain('data-testid="task-bulk-select"');
    expect(readOnlyWithKeyHtml).not.toContain('data-testid="task-card-menu-trigger"');
  });

  it('renders QuickAddTask with a single plus icon and no duplicate text prefix in EN and VI', () => {
    const enHtml = renderToStaticMarkup(
      wrap('en', <ProjectBoardView {...noopBoardProps} tasks={[sampleTask()]} />),
    );
    const viHtml = renderToStaticMarkup(
      wrap('vi', <ProjectBoardView {...noopBoardProps} tasks={[sampleTask()]} />),
    );

    expect(enHtml).toContain('data-testid="quick-add-todo"');
    expect(enHtml).toContain('<span>Add task</span>');
    expect(enHtml).not.toContain('+ Add task');
    expect(viHtml).toContain('<span>Thêm việc</span>');
    expect(viHtml).not.toContain('+ Thêm việc');
  });
});
