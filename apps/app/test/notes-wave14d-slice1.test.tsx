// SPDX-License-Identifier: AGPL-3.0-only
// Wave 14D Slice 1 (#6953): full-bleed /notes, nested Notes sidebar under Ghi chu,
// notes-nav-prefs persistence & JSDOM safety, 3-pane default layout, Focus Mode, and Right Inspector.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  type Note,
  type NoteSummary,
  type NotebooksResponse,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { installedApps } from '../src/lib/apps.ts';
import { matchesNotesBucket, parseNotesSearch, type NotesSearch } from '../src/lib/notes.ts';
import {
  buildNotesHref,
  clearPendingNotesNav,
  getNotesFocusMode,
  getNotesInspectorOpen,
  getNotesSidebarExpanded,
  isNotesPath,
  parseNotesNavSearch,
  peekPendingNotesNav,
  setNotesFocusMode,
  setNotesInspectorOpen,
  setNotesSidebarExpanded,
  setPendingNotesNav,
} from '../src/lib/notes-nav-prefs.ts';
import { isFullBleedWorkspacePath } from '../src/lib/project-nav-prefs.ts';

const NOTE_ID = '11111111-1111-4111-8111-111111111111';
const NB_ID = '22222222-2222-4222-8222-222222222222';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  pathname: '/demo/notes',
  searchStr: '',
  search: {} as NotesSearch,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/lib/notes-nav-prefs.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/notes-nav-prefs.ts')>();
  return {
    ...actual,
    useNotesFocusMode: () => [actual.getNotesFocusMode(), actual.setNotesFocusMode] as const,
    useNotesInspectorOpen: () => [actual.getNotesInspectorOpen(), actual.setNotesInspectorOpen] as const,
    useNotesSidebarExpanded: () => [actual.getNotesSidebarExpanded(), actual.setNotesSidebarExpanded] as const,
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: String,
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
  } & Record<string, unknown>) => {
    const { activeOptions: _a, search: _s, ...anchor } = rest;
    let href = to.replace('$slug', params?.slug ?? '');
    if (params?.id) href = href.replace('$id', params.id);
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'demo' }),
  useSearch: () => state.search,
  useLocation: () => ({ pathname: state.pathname, searchStr: state.searchStr }),
  useNavigate: () => () => Promise.resolve(),
}));

const { ShellNav } = await import('../src/components/app-nav.tsx');
const { NoteInspectorPane } = await import('../src/components/note-inspector-pane.tsx');
const { NotebooksSidebar } = await import('../src/components/note-notebooks.tsx');
const { NotesPage } = await import('../src/routes/notes.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeNoteSummary(overrides: Partial<NoteSummary> & { id: string; title: string }): NoteSummary {
  return {
    authorUserId: 'user-1',
    mine: true,
    notebookId: NB_ID,
    visibility: 'private',
    tags: ['khach-hang'],
    pinned: false,
    tainted: false,
    revision: 1,
    createdAt: '2026-12-06T01:00:00.000Z',
    updatedAt: '2026-12-06T02:00:00.000Z',
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    ...makeNoteSummary({ id: NOTE_ID, title: 'Biên bản họp khách hàng' }),
    body: '## Quyết định\n- [ ] Gửi báo giá',
    links: [],
    attachments: [],
    ...overrides,
  };
}

const originalWindow = globalThis.window;

afterEach(() => {
  clearPendingNotesNav();
  state.search = {};
  state.searchStr = '';
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, 'window');
  } else {
    Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
  }
});

function installMockStorageWindow(): Map<string, string> {
  const store = new Map<string, string>();
  const mockWin = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    location: { search: '' },
  };
  Object.defineProperty(globalThis, 'window', { value: mockWin, configurable: true, writable: true });
  return store;
}

function seedNotesCache(): void {
  state.client.clear();
  state.client.setQueryData(['me', 'get'], {
    userId: 'user-1',
    email: 'owner@example.com',
    orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' }],
  });
  const notebooks: NotebooksResponse = {
    notebooks: [
      {
        id: NB_ID,
        authorUserId: 'user-1',
        mine: true,
        editable: true,
        visibility: 'private',
        name: 'Khách VIP',
        stackName: 'Kinh doanh',
        pinned: false,
        sortKey: '0001',
        noteCount: 2,
        revision: 1,
        createdAt: '2026-12-06T01:00:00.000Z',
        updatedAt: '2026-12-06T01:00:00.000Z',
      },
    ],
    allCount: 2,
    unfiledCount: 0,
  };
  state.client.setQueryData(['notes', 'notebooks', 'list', {}], notebooks);
  const note = makeNote();
  state.client.setQueryData(['notes', 'list', { view: 'mine' }], [note]);
  state.client.setQueryData(['notes', 'list', { view: 'shared' }], []);
  state.client.setQueryData(['notes', 'get', { noteId: NOTE_ID }], note);
  state.client.setQueryData(['notes', 'backlinks', { noteId: NOTE_ID }], []);
}

describe('Wave 14D Slice 1 (#6953): full-bleed Notes, nested sidebar, Focus Mode, and Right Inspector', () => {
  it('enables full-bleed for /$slug/notes and Teamwork list routes while preserving non-full-bleed routes', () => {
    expect(isFullBleedWorkspacePath('/demo/notes')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/notes/')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/notes/abc-123')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/my-work')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/projects')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/projects/p-1')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/tasks')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/meetings')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/tasks/task-1')).toBe(false);
    expect(isFullBleedWorkspacePath('/demo/meetings/m-1')).toBe(false);
    expect(isFullBleedWorkspacePath('/demo/overview')).toBe(false);
    expect(isFullBleedWorkspacePath('/demo/settings')).toBe(false);
  });

  it('persists focus mode, inspector open, and sidebar expansion safely even under bare window stubs', () => {
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
    expect(getNotesFocusMode()).toBe(false);
    expect(getNotesInspectorOpen()).toBe(false);
    expect(getNotesSidebarExpanded()).toBe(true);
    expect(() => setNotesFocusMode(true)).not.toThrow();
    expect(() => setNotesInspectorOpen(false)).not.toThrow();
    expect(() => setNotesSidebarExpanded(false)).not.toThrow();

    installMockStorageWindow();
    expect(getNotesFocusMode()).toBe(false);
    setNotesFocusMode(true);
    expect(getNotesFocusMode()).toBe(true);
    setNotesFocusMode(false);
    expect(getNotesFocusMode()).toBe(false);

    expect(getNotesInspectorOpen()).toBe(false);
    setNotesInspectorOpen(true);
    expect(getNotesInspectorOpen()).toBe(true);
    setNotesInspectorOpen(false);
    expect(getNotesInspectorOpen()).toBe(false);

    setNotesSidebarExpanded(false);
    expect(getNotesSidebarExpanded()).toBe(false);

    expect(isNotesPath('/demo/notes')).toBe(true);
    expect(isNotesPath('/demo/projects')).toBe(false);
    expect(parseNotesNavSearch('?bucket=daily')).toEqual({ view: 'daily' });
    expect(parseNotesNavSearch('?bucket=meetings')).toEqual({ view: 'meetings' });
    expect(parseNotesNavSearch(`?notebook=${NB_ID}`)).toEqual({ view: 'notebook', notebookId: NB_ID });
    expect(buildNotesHref('demo', { view: 'all' })).toBe('/demo/notes');
    expect(buildNotesHref('demo', { view: 'daily' })).toBe('/demo/notes?bucket=daily');
    expect(buildNotesHref('demo', { view: 'meetings' })).toBe('/demo/notes?bucket=meetings');
    expect(buildNotesHref('demo', { view: 'notebook', notebookId: NB_ID })).toBe(`/demo/notes?notebook=${NB_ID}`);

    // StrictMode-safe: peekPendingNotesNav stays idempotent until explicitly cleared.
    setPendingNotesNav({ view: 'daily' });
    expect(peekPendingNotesNav()).toEqual({ view: 'daily' });
    expect(peekPendingNotesNav()).toEqual({ view: 'daily' });
    clearPendingNotesNav();
    expect(peekPendingNotesNav()).toBeNull();

    // Bucket search parsing and note bucket matcher.
    expect(parseNotesSearch({ bucket: 'daily' })).toEqual({ bucket: 'daily' });
    expect(parseNotesSearch({ bucket: 'meetings' })).toEqual({ bucket: 'meetings' });
    expect(parseNotesSearch({ bucket: 'invalid' })).toEqual({});
    expect(matchesNotesBucket({ title: 'Nhật ký 2026-12-06', tags: [] }, 'daily')).toBe(true);
    expect(matchesNotesBucket({ title: 'Biên bản họp tuần', tags: [] }, 'meetings')).toBe(true);
    expect(matchesNotesBucket({ title: 'Danh mục vật tư', tags: ['kho'] }, 'meetings')).toBe(false);
  });

  it('suppresses ShellNav secondary sidebar on desktop for standalone Notes app and exposes Daily/Meetings filters in NotebooksSidebar (#13691)', () => {
    installMockStorageWindow();
    state.pathname = '/demo/notes';
    state.searchStr = '?bucket=daily';
    const apps = installedApps(Object.keys(MODULE_SCREENS) as Array<keyof typeof MODULE_SCREENS>);
    const navProps = {
      slug: 'demo',
      apps,
      app: 'notes' as const,
      badges: {},
      notesEnabled: true,
      orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo' }],
      email: 'owner@example.com',
      onOpenPalette: () => {},
      paletteKeys: 'Ctrl K',
    };

    expect(renderWithIntl('vi', <ShellNav {...navProps} />)).toBe('');
    expect(renderWithIntl('en', <ShellNav {...navProps} />)).toBe('');

    const viSidebar = renderWithIntl(
      'vi',
      <NotebooksSidebar
        slug="demo"
        canWrite={true}
        notebooks={[]}
        allCount={5}
        unfiledCount={2}
        selectedNotebook={undefined}
        selectedStack={undefined}
        selectedBucket="daily"
        onSelectFilter={() => {}}
        onSelectBucket={() => {}}
      />,
    );
    expect(viSidebar).toContain('data-testid="notebook-filter-daily"');
    expect(viSidebar).toContain('data-testid="notebook-filter-meetings"');
    expect(viSidebar).toContain('Nhật ký ngày');
    expect(viSidebar).toContain('Ghi chú cuộc họp');
    expect(viSidebar).toMatch(/<button[^>]*data-testid="notebook-filter-daily"[^>]*aria-pressed="true"|<button[^>]*aria-pressed="true"[^>]*data-testid="notebook-filter-daily"/);

    const enSidebar = renderWithIntl(
      'en',
      <NotebooksSidebar
        slug="demo"
        canWrite={true}
        notebooks={[]}
        allCount={5}
        unfiledCount={2}
        selectedNotebook={undefined}
        selectedStack={undefined}
        selectedBucket="meetings"
        onSelectFilter={() => {}}
        onSelectBucket={() => {}}
      />,
    );
    expect(enSidebar).toContain('Daily notes');
    expect(enSidebar).toContain('Meeting notes');
    expect(enSidebar).toMatch(/<button[^>]*data-testid="notebook-filter-meetings"[^>]*aria-pressed="true"|<button[^>]*aria-pressed="true"[^>]*data-testid="notebook-filter-meetings"/);
  });

  it('renders calm 2-pane Notes layout by default, opens tabbed Inspector on demand, and hides note list and inspector in Focus Mode', () => {
    installMockStorageWindow();
    seedNotesCache();
    state.search = { list: 'mine', note: NOTE_ID };

    // Default Wave 20 layout (Focus Mode off, Inspector closed by default) in vi & en.
    const defaultVi = renderWithIntl('vi', <NotesPage />);
    expect(defaultVi).toContain('data-testid="notes-focus-mode-toggle"');
    expect(defaultVi).toContain('Tập trung');
    expect(defaultVi).toContain('data-testid="note-doc-outline-btn"');
    expect(defaultVi).toContain('Mục lục');
    expect(defaultVi).toContain('data-testid="note-doc-details-btn"');
    expect(defaultVi).toContain('Chi tiết');
    expect(defaultVi).toContain('data-testid="note-doc-vy-btn"');
    expect(defaultVi).toContain('data-testid="notes-note-list"');
    expect(defaultVi).toContain('data-testid="notes-editor-pane"');
    expect(defaultVi).not.toContain('data-testid="notes-right-inspector"');

    const defaultEn = renderWithIntl('en', <NotesPage />);
    expect(defaultEn).toContain('Focus');
    expect(defaultEn).toContain('Outline');
    expect(defaultEn).toContain('Details');
    expect(defaultEn).not.toContain('data-testid="notes-right-inspector"');

    // Inspector opened: renders 4-tab slide-over shell, with Details tab hosting notebook, backlinks, and history.
    setNotesInspectorOpen(true);
    const openedVi = renderWithIntl('vi', <NotesPage />);
    expect(openedVi).toContain('data-testid="notes-right-inspector"');
    expect(openedVi).toContain('data-testid="note-inspector-tab-outline"');
    expect(openedVi).toContain('data-testid="note-inspector-tab-details"');
    expect(openedVi).toContain('data-testid="note-inspector-tab-vy"');

    const detailsTabHtml = renderWithIntl(
      'vi',
      <NoteInspectorPane
        note={makeNote()}
        slug="demo"
        role="owner"
        currentList="mine"
        notebooks={[]}
        editable
        mayManage
        writer
        inTrash={false}
        locked={false}
        blocked={false}
        saveConflictOrError={false}
        summarySyncError={false}
        titleValue="Biên bản họp khách hàng"
        bodyValue="## Quyết định"
        tagsValue=""
        onChangeTags={() => {}}
        onClickTag={() => {}}
        onChangeNotebook={() => {}}
        notebookAssignPending={false}
        notebookAssignError={null}
        onAddLink={async () => undefined}
        linkAddPending={false}
        linkAddError={null}
        onClearLinkAddError={() => {}}
        onRemoveLink={() => {}}
        removingLinkId={undefined}
        linkRemoveError={null}
        onRestored={async () => undefined}
        onSummaryApplyingChange={() => {}}
        onSummaryAccepted={async () => undefined}
        onTaskProposalCreated={() => {}}
        activeTab="details"
      />,
    );
    expect(detailsTabHtml).toContain('data-testid="note-notebook-select"');
    expect(detailsTabHtml).toContain('data-testid="note-backlinks"');
    expect(detailsTabHtml).toContain('data-testid="note-version-history-open"');

    // Focus Mode ON: hides both middle Note List and Right Inspector, centers editor canvas.
    setNotesFocusMode(true);
    const focusHtml = renderWithIntl('vi', <NotesPage />);
    expect(focusHtml).toContain('data-focus-mode="true"');
    expect(focusHtml).toContain('data-testid="notes-editor-pane"');
    expect(focusHtml).toContain('max-w-3xl');
    expect(focusHtml).not.toContain('data-testid="notes-note-list"');
    expect(focusHtml).not.toContain('data-testid="notes-right-inspector"');

    // Inspector collapsed with Focus Mode OFF: keeps Note List + Editor, hides Right Inspector.
    setNotesFocusMode(false);
    setNotesInspectorOpen(false);
    const collapsedHtml = renderWithIntl('vi', <NotesPage />);
    expect(collapsedHtml).toContain('data-testid="notes-note-list"');
    expect(collapsedHtml).toContain('data-testid="notes-editor-pane"');
    expect(collapsedHtml).not.toContain('data-testid="notes-right-inspector"');
  });
});
