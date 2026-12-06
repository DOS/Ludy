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
  pathname: '/o/demo/notes',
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
  it('enables full-bleed for /o/$slug/notes and preserves non-full-bleed routes', () => {
    expect(isFullBleedWorkspacePath('/o/demo/notes')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/demo/notes/')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/demo/notes/abc-123')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/demo/my-work')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/demo/projects/p-1')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/demo/overview')).toBe(false);
    expect(isFullBleedWorkspacePath('/o/demo/tasks')).toBe(false);
    expect(isFullBleedWorkspacePath('/o/demo/settings')).toBe(false);
  });

  it('persists focus mode, inspector open, and sidebar expansion safely even under bare window stubs', () => {
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
    expect(getNotesFocusMode()).toBe(false);
    expect(getNotesInspectorOpen()).toBe(true);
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

    expect(getNotesInspectorOpen()).toBe(true);
    setNotesInspectorOpen(false);
    expect(getNotesInspectorOpen()).toBe(false);
    setNotesInspectorOpen(true);
    expect(getNotesInspectorOpen()).toBe(true);

    setNotesSidebarExpanded(false);
    expect(getNotesSidebarExpanded()).toBe(false);

    expect(isNotesPath('/o/demo/notes')).toBe(true);
    expect(isNotesPath('/o/demo/projects')).toBe(false);
    expect(parseNotesNavSearch('?bucket=daily')).toEqual({ view: 'daily' });
    expect(parseNotesNavSearch('?bucket=meetings')).toEqual({ view: 'meetings' });
    expect(parseNotesNavSearch(`?notebook=${NB_ID}`)).toEqual({ view: 'notebook', notebookId: NB_ID });
    expect(buildNotesHref('demo', { view: 'all' })).toBe('/o/demo/notes');
    expect(buildNotesHref('demo', { view: 'daily' })).toBe('/o/demo/notes?bucket=daily');
    expect(buildNotesHref('demo', { view: 'meetings' })).toBe('/o/demo/notes?bucket=meetings');
    expect(buildNotesHref('demo', { view: 'notebook', notebookId: NB_ID })).toBe(`/o/demo/notes?notebook=${NB_ID}`);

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

  it('renders nested Notes smart buckets and notebooks directly underneath Ghi chu in ShellNav', () => {
    installMockStorageWindow();
    state.pathname = '/o/demo/notes';
    state.searchStr = '?bucket=daily';
    const apps = installedApps(Object.keys(MODULE_SCREENS) as Array<keyof typeof MODULE_SCREENS>);
    const sidebarNotes = {
      allCount: 5,
      notebooks: [{ id: NB_ID, name: 'Khách VIP', stackName: 'Kinh doanh', noteCount: 2 }],
    };
    const navProps = {
      slug: 'demo',
      apps,
      app: 'teamwork' as const,
      badges: {},
      sidebarNotes,
      notesEnabled: true,
      orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo' }],
      email: 'owner@example.com',
      onOpenPalette: () => {},
      paletteKeys: 'Ctrl K',
    };

    const viHtml = renderWithIntl('vi', <ShellNav {...navProps} />);
    expect(viHtml).toContain('sidebar-notes-toggle');
    expect(viHtml).toContain('sidebar-notes-list');
    expect(viHtml).toContain('sidebar-notes-all');
    expect(viHtml).toContain('Tất cả ghi chú');
    expect(viHtml).toContain('sidebar-notes-daily');
    expect(viHtml).toContain('Nhật ký ngày');
    expect(viHtml).toContain('sidebar-notes-meetings');
    expect(viHtml).toContain('Ghi chú cuộc họp');
    expect(viHtml).toContain(`sidebar-notes-notebook-${NB_ID}`);
    expect(viHtml).toContain('Khách VIP');

    const enHtml = renderWithIntl('en', <ShellNav {...navProps} />);
    expect(enHtml).toContain('All notes');
    expect(enHtml).toContain('Daily notes');
    expect(enHtml).toContain('Meeting notes');
    expect(enHtml).toContain('Notebooks');
  });

  it('renders 3-pane Notes layout by default, hides note list and inspector in Focus Mode, and supports inspector collapse', () => {
    installMockStorageWindow();
    seedNotesCache();
    state.search = { list: 'mine', note: NOTE_ID };

    // Default 3-pane layout (Focus Mode off, Inspector open) in vi & en.
    const defaultVi = renderWithIntl('vi', <NotesPage />);
    expect(defaultVi).toContain('data-testid="notes-focus-mode-toggle"');
    expect(defaultVi).toContain('Tập trung');
    expect(defaultVi).toContain('data-testid="notes-inspector-toggle"');
    expect(defaultVi).toContain('Thông tin');
    expect(defaultVi).toContain('data-testid="notes-note-list"');
    expect(defaultVi).toContain('data-testid="notes-editor-pane"');
    expect(defaultVi).toContain('data-testid="notes-right-inspector"');
    expect(defaultVi).toContain('data-testid="note-notebook-select"');
    expect(defaultVi).toContain('data-testid="note-backlinks"');
    expect(defaultVi).toContain('data-testid="note-version-history-open"');

    const defaultEn = renderWithIntl('en', <NotesPage />);
    expect(defaultEn).toContain('Focus');
    expect(defaultEn).toContain('Inspector');
    expect(defaultEn).toContain('data-testid="notes-right-inspector"');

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
