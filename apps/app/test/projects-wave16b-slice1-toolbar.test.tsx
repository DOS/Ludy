// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Wave 16B Slice 1 (#7975): unified Work Items toolbar,
// inline search, quick saved views, Vy quick menu, unique CSV export, and mobile snap board.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectSavedView, ProjectSeat, ProjectTaskCard } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { DEFAULT_PROJECT_DISPLAY_PREFS } from '../src/lib/project-display-prefs.ts';
import { defaultProjectView } from '../src/lib/projects.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => vi.fn(),
    useLocation: () => ({ pathname: '/o/demo-org/projects/00000000-0000-4000-8000-000000000001', searchStr: '' }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) =>
      createElement('a', { href: to ?? '#', ...rest }, children),
  };
});

const { ProjectBoardView } = await import('../src/components/project-board.tsx');
const { ProjectWorkToolbar, resolveSavedViewDeselectState, resolveVyQuickMenuActions } = await import(
  '../src/components/project-work-toolbar.tsx'
);

const qc = new QueryClient();

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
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
  title: 'Kỹ sư Frontend',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u1', displayName: 'Minh', email: 'minh@example.com' },
};

const SAVED_VIEW_1: ProjectSavedView = {
  id: '00000000-0000-4000-8000-000000000501',
  projectId: '00000000-0000-4000-8000-000000000001',
  ownerId: '00000000-0000-4000-8000-000000000099',
  name: 'Việc khẩn cấp',
  viewMode: 'board',
  filters: { priority: 'urgent' },
  sort: null,
  shared: true,
  mine: true,
  canChange: true,
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const SAVED_VIEW_2: ProjectSavedView = {
  id: '00000000-0000-4000-8000-000000000502',
  projectId: '00000000-0000-4000-8000-000000000001',
  ownerId: '00000000-0000-4000-8000-000000000099',
  name: 'Của tôi',
  viewMode: 'list',
  filters: {},
  sort: null,
  shared: false,
  mine: true,
  canChange: true,
  updatedAt: '2026-12-02T00:00:00.000Z',
};

function sampleTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    title: 'Hoàn thiện giao diện thanh công cụ',
    description: null,
    status: 'todo',
    columnId: null,
    assigneePositionId: SEAT.id,
    due: '2026-12-20T10:00:00.000Z',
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
    taskKey: 'LUD-101',
    parentTaskId: null,
    subIssueCount: 0,
    subIssueDoneCount: 0,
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

const baseToolbarProps = {
  view: 'board' as const,
  onViewChange: () => undefined,
  search: '',
  onSearchChange: () => undefined,
  savedViews: [] as readonly ProjectSavedView[],
  activeSavedViewId: null,
  onSelectSavedView: () => undefined,
  filterSlot: <button type="button" data-testid="project-filter-button">Filter</button>,
  displaySlot: <button type="button" data-testid="project-display-button">Display</button>,
  canEdit: true,
  onOpenWeeklyStatus: () => undefined,
  onOpenProposeFromSource: () => undefined,
  showExportCsv: true,
  exportCsvDisabled: false,
  onExportCsv: () => undefined,
};

describe('Wave 16B Slice 1: Unified Work Items Toolbar & Mobile Snap Board (#7975)', () => {
  it('renders inline search with keyboard hint when empty and clear button when non-empty', () => {
    const emptyHtml = renderToStaticMarkup(wrap('vi', <ProjectWorkToolbar {...baseToolbarProps} search="" />));
    expect(emptyHtml).toContain('data-testid="project-work-toolbar"');
    expect(emptyHtml).toContain('data-testid="project-inline-search"');
    expect(emptyHtml).toMatch(/maxlength="100"/i);
    expect(emptyHtml).toContain('>/<');
    expect(emptyHtml).not.toContain('data-testid="project-inline-search-clear"');
    expect(emptyHtml).toContain('data-testid="view-toggle-board"');
    expect(emptyHtml).toContain('data-testid="view-toggle-list"');
    expect(emptyHtml).toContain('data-testid="view-toggle-timeline"');
    expect(emptyHtml).toContain('data-testid="project-vy-quick-menu"');
    expect(emptyHtml).toContain('data-testid="project-filter-button"');
    expect(emptyHtml).toContain('data-testid="project-display-button"');

    const timelineHtml = renderToStaticMarkup(
      wrap('vi', <ProjectWorkToolbar {...baseToolbarProps} view="timeline" search="" />),
    );
    expect(timelineHtml).not.toContain('data-testid="project-inline-search"');

    const filledHtml = renderToStaticMarkup(wrap('vi', <ProjectWorkToolbar {...baseToolbarProps} search="báo giá" />));
    expect(filledHtml).toContain('data-testid="project-inline-search-clear"');
    expect(filledHtml).toContain(catalog('vi').projects.workToolbar.clearSearch);
    expect(filledHtml).not.toContain('>/<');
  });

  it('renders quick saved views only when saved views exist without duplicating project-saved-views-bar', () => {
    const noViewsHtml = renderToStaticMarkup(wrap('vi', <ProjectWorkToolbar {...baseToolbarProps} savedViews={[]} />));
    expect(noViewsHtml).not.toContain('data-testid="project-quick-saved-views"');

    const withViewsHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkToolbar
          {...baseToolbarProps}
          savedViews={[SAVED_VIEW_1, SAVED_VIEW_2]}
          activeSavedViewId={SAVED_VIEW_1.id}
        />,
      ),
    );
    expect(withViewsHtml).toContain('data-testid="project-quick-saved-views"');
    expect(withViewsHtml).toContain(`data-testid="project-quick-saved-view-${SAVED_VIEW_1.id}"`);
    expect(withViewsHtml).toContain(`data-testid="project-quick-saved-view-${SAVED_VIEW_2.id}"`);
    expect(withViewsHtml).toContain('aria-pressed="true"');
    expect(withViewsHtml).toContain('Việc khẩn cấp');
    expect(withViewsHtml).toContain('Của tôi');
    expect(withViewsHtml).not.toContain('data-testid="project-saved-views-bar"');
  });

  it('restores prior view and filters when toggling off an active saved view pill without forcing board', () => {
    type TestFilters = { search: string; priorityFilters: readonly string[] };
    const priorSnapshot: { view: 'board' | 'list' | 'timeline'; filters: TestFilters } = {
      view: 'list',
      filters: { search: 'hợp đồng', priorityFilters: ['high'] },
    };
    const emptyFilters: TestFilters = { search: '', priorityFilters: [] };

    expect(resolveSavedViewDeselectState(priorSnapshot, 'board', emptyFilters)).toEqual(priorSnapshot);
    expect(resolveSavedViewDeselectState<typeof priorSnapshot.view, TestFilters>(null, 'timeline', emptyFilters)).toEqual({
      view: 'timeline',
      filters: emptyFilters,
    });
  });

  it('resolves Vy quick menu actions for editor vs viewer', () => {
    expect(resolveVyQuickMenuActions({ canEdit: true, hasProposeFromSource: true })).toEqual([
      'weekly_status',
      'propose_from_source',
    ]);
    expect(resolveVyQuickMenuActions({ canEdit: false, hasProposeFromSource: true })).toEqual(['weekly_status']);
    expect(resolveVyQuickMenuActions({ canEdit: true, hasProposeFromSource: false })).toEqual(['weekly_status']);
  });

  it('renders project-export-csv-button only when showExportCsv is true so it is never duplicated', () => {
    const visibleCsvHtml = renderToStaticMarkup(
      wrap('en', <ProjectWorkToolbar {...baseToolbarProps} showExportCsv={true} />),
    );
    const matches = visibleCsvHtml.match(/data-testid="project-export-csv-button"/g) ?? [];
    expect(matches).toHaveLength(1);

    const hiddenCsvHtml = renderToStaticMarkup(
      wrap('en', <ProjectWorkToolbar {...baseToolbarProps} showExportCsv={false} />),
    );
    expect(hiddenCsvHtml).not.toContain('data-testid="project-export-csv-button"');
  });

  it('keeps mobile default view as list and renders horizontal-snap board with mobile column-jump pills', () => {
    expect(defaultProjectView(375)).toBe('list');
    expect(defaultProjectView(767)).toBe('list');
    expect(defaultProjectView(768)).toBe('board');

    const boardHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          projectId="00000000-0000-4000-8000-000000000001"
          view="board"
          tasks={[
            sampleTask({ id: '00000000-0000-4000-8000-000000000101', status: 'todo' }),
            sampleTask({ id: '00000000-0000-4000-8000-000000000102', status: 'in_progress' }),
          ]}
          seats={[SEAT]}
          displayPrefs={DEFAULT_PROJECT_DISPLAY_PREFS}
          canEdit={true}
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );

    expect(boardHtml).toContain('data-testid="board-mobile-column-pills"');
    expect(boardHtml).toContain('md:hidden');
    expect(boardHtml).toContain('data-testid="board-mobile-column-pill-todo"');
    expect(boardHtml).toContain('data-testid="board-mobile-column-pill-in_progress"');
    expect(boardHtml).toContain('min-h-11');
    expect(boardHtml).toContain('max-md:snap-x');
    expect(boardHtml).toContain('max-md:snap-mandatory');
    expect(boardHtml).toContain('max-md:overflow-x-auto');
    expect(boardHtml).toContain('max-md:w-[85vw]');
    expect(boardHtml).toContain('max-md:snap-start');
  });
});
