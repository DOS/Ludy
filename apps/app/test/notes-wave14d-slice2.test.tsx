// SPDX-License-Identifier: AGPL-3.0-only
// Wave 14D Slice 2 (#6954): live slash (/) block editor commands, [[ wikilink picker,
// callout block rendering, synced checklist indicator, and 1-click idempotent Daily Note workflow.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  type Note,
  type NoteSummary,
  type NotebooksResponse,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { Markdown, parseBlocks } from '../src/lib/markdown.tsx';
import {
  NOTE_SLASH_COMMANDS,
  applySlashCommand,
  buildDailyNotePayload,
  filterSlashCommands,
  filterWikilinkNotes,
  findActiveSlashCommand,
  findTodayDailyNote,
  todayLocalDate,
  type NoteSlashCommandItem,
} from '../src/lib/note-editor-commands.ts';
import { findActiveWikiAutocomplete, insertWikiLinkAt, type NotesSearch } from '../src/lib/notes.ts';
import { clearPendingNotesNav } from '../src/lib/notes-nav-prefs.ts';

const NOTE_ID = '11111111-1111-4111-8111-111111111111';
const NOTE_2_ID = '22222222-2222-4222-8222-222222222222';
const NB_ID = '33333333-3333-4333-8333-333333333333';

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

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const MenuCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <MenuCtx.Provider value={{ open, setOpen }}>{children}</MenuCtx.Provider>;
    },
    DropdownMenuTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        const rProps = render.props as Record<string, unknown>;
        return cloneElement(
          render as React.ReactElement<Record<string, unknown>>,
          { ...rest, onClick },
          children ?? (rProps.children as ReactNode),
        );
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    DropdownMenuContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return ctx.open ? <div role="menu" {...rest}>{children}</div> : null;
    },
    DropdownMenuItem: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClick?.();
            ctx.setOpen(false);
          }}
          {...rest}
        >
          {children}
        </button>
      );
    },
    DropdownMenuRadioGroup: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div role="radiogroup" {...rest}>{children}</div>
    ),
    DropdownMenuRadioItem: ({ children, value, ...rest }: { children?: ReactNode; value: string } & Record<string, unknown>) => (
      <button type="button" role="menuitemradio" data-value={value} {...rest}>
        {children}
      </button>
    ),
    DropdownMenuSeparator: () => <hr />,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NoteSlashMenu, NoteWikilinkMenu } = await import('../src/components/note-slash-menu.tsx');
const { NotesPage } = await import('../src/routes/notes.tsx');

const domHarness = createScopedDomHarness(() => {
  state.client.clear();
});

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
    tags: [],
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
    body: '> [!NOTE]\n> Ghi chú quan trọng\n\n- [ ] Gửi báo giá',
    links: [],
    attachments: [],
    ...overrides,
  };
}

function seedNotesCache(role: 'owner' | 'member' | 'viewer' = 'owner', notes: NoteSummary[] = [makeNote()]): void {
  state.client.clear();
  state.client.setQueryData(['me', 'get'], {
    userId: 'user-1',
    email: 'owner@example.com',
    orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo', role }],
  });
  const notebooks: NotebooksResponse = {
    notebooks: [],
    allCount: notes.length,
    unfiledCount: notes.length,
  };
  state.client.setQueryData(['notes', 'notebooks', 'list', {}], notebooks);
  state.client.setQueryData(['notes', 'list', { view: 'mine' }], notes);
  state.client.setQueryData(['notes', 'list', { view: 'shared' }], []);
  if (notes[0]) {
    state.client.setQueryData(['notes', 'get', { noteId: notes[0].id }], makeNote(notes[0]));
  }
}

afterEach(async () => {
  await domHarness.teardownScopedDom();
  clearPendingNotesNav();
  state.search = {};
  state.searchStr = '';
});

describe('Wave 14D Slice 2 (#6954): slash commands, wikilink picker, callouts, and Daily Note', () => {
  it('detects slash (/) triggers cleanly and ignores URLs, code blocks, inline code, and active wikilinks', () => {
    expect(findActiveSlashCommand('/', 1)).toEqual({ from: 0, query: '' });
    expect(findActiveSlashCommand('/todo', 5)).toEqual({ from: 0, query: 'todo' });
    expect(findActiveSlashCommand('Dòng 1\n  /callout', 17)).toEqual({ from: 9, query: 'callout' });
    expect(findActiveSlashCommand('Ghi chú /h2', 11)).toEqual({ from: 8, query: 'h2' });

    // Must not trigger inside URLs, mid-word slashes, fenced code, inline code, or [[ wikilinks.
    expect(findActiveSlashCommand('https://ludy.vn/notes', 21)).toBeNull();
    expect(findActiveSlashCommand('ngay/thang', 10)).toBeNull();
    expect(findActiveSlashCommand('```\n/todo', 9)).toBeNull();
    expect(findActiveSlashCommand('`/todo', 6)).toBeNull();
    expect(findActiveSlashCommand('[[Kế hoạch /todo', 16)).toBeNull();
    expect(findActiveSlashCommand('/todo done', 10)).toBeNull();
  });

  it('filters slash commands in Vietnamese and English and inserts every block with accurate caret position', () => {
    const items: NoteSlashCommandItem[] = NOTE_SLASH_COMMANDS.map((spec) => ({
      ...spec,
      label: spec.id,
      description: spec.keywords.join(' '),
    }));
    expect(filterSlashCommands('', items).length).toBeGreaterThanOrEqual(8);
    expect(filterSlashCommands('h1', items).map((c) => c.id)).toEqual(['h1']);
    expect(filterSlashCommands('viec', items).map((c) => c.id)).toEqual(['todo']);
    expect(filterSlashCommands('callout', items).map((c) => c.id)).toEqual(['callout']);
    expect(filterSlashCommands('bang', items).map((c) => c.id)).toEqual(['table']);
    expect(filterSlashCommands('code', items).map((c) => c.id)).toContain('code');
    expect(filterSlashCommands('lien ket', items).map((c) => c.id)).toEqual(['wikilink']);

    expect(applySlashCommand('/h1', 0, 3, 'h1')).toEqual({ value: '# ', caret: 2 });
    expect(applySlashCommand('/h2', 0, 3, 'h2')).toEqual({ value: '## ', caret: 3 });
    expect(applySlashCommand('/h3', 0, 3, 'h3')).toEqual({ value: '### ', caret: 4 });
    expect(applySlashCommand('A\n/todo', 2, 7, 'todo')).toEqual({ value: 'A\n- [ ] ', caret: 8 });
    expect(applySlashCommand('/callout', 0, 8, 'callout')).toEqual({ value: '> [!NOTE]\n> ', caret: 12 });
    expect(applySlashCommand('/code', 0, 5, 'code')).toEqual({ value: '```\n\n```', caret: 4 });
    expect(applySlashCommand('/link', 0, 5, 'wikilink')).toEqual({ value: '[[', caret: 2 });

    const tableRes = applySlashCommand('/table', 0, 6, 'table', { tableCol1: 'Cột 1', tableCol2: 'Cột 2' });
    expect(tableRes.value).toBe('| Cột 1 | Cột 2 |\n| --- | --- |\n|  |  |');
    expect(tableRes.value.slice(tableRes.caret - 2, tableRes.caret + 1)).toBe('|  ');
  });

  it('filters [[ wikilink candidates with Vietnamese diacritic folding and inserts [[Title]] cleanly', () => {
    const candidates: NoteSummary[] = [
      makeNoteSummary({ id: NOTE_ID, title: 'Kế hoạch quý 4' }),
      makeNoteSummary({ id: NOTE_2_ID, title: 'Quy trình xuất hóa đơn' }),
    ];

    expect(findActiveWikiAutocomplete('Xem [[ke hoach', 14)).toEqual({ from: 4, query: 'ke hoach' });
    expect(filterWikilinkNotes(candidates, 'ke hoach').map((n) => n.id)).toEqual([NOTE_ID]);
    expect(filterWikilinkNotes(candidates, 'hóa đơn').map((n) => n.id)).toEqual([NOTE_2_ID]);

    const inserted = insertWikiLinkAt('Xem [[ke hoach', 4, 14, candidates[0]!);
    expect(inserted).toEqual({ value: 'Xem [[Kế hoạch quý 4]]', caret: 22 });
  });

  it('finds today Daily Note idempotently and builds structured vi/en Daily Note payloads', () => {
    const today = todayLocalDate('Asia/Ho_Chi_Minh', Date.parse('2026-12-06T03:00:00.000Z'));
    expect(today).toBe('2026-12-06');

    const trashedDaily = makeNoteSummary({
      id: NOTE_2_ID,
      title: 'Nhật ký 2026-12-06',
      tags: ['daily'],
      deletedAt: '2026-12-06T02:00:00.000Z',
    });
    const activeDaily = makeNoteSummary({
      id: NOTE_ID,
      title: 'Nhật ký 2026-12-06',
      tags: ['daily'],
    });
    const otherNote = makeNoteSummary({
      id: '44444444-4444-4444-8444-444444444444',
      title: 'Nhật ký 2026-12-05',
      tags: ['daily'],
    });

    expect(findTodayDailyNote([trashedDaily, otherNote], today)).toBeNull();
    expect(findTodayDailyNote([trashedDaily, otherNote, activeDaily], today)?.id).toBe(NOTE_ID);

    const viPayload = buildDailyNotePayload(today, 'vi');
    expect(viPayload.title).toBe('Nhật ký 2026-12-06');
    expect(viPayload.tags).toEqual(['daily']);
    expect(viPayload.body).toContain('## Mục tiêu hôm nay');
    expect(viPayload.body).toContain('## Ghi chú nhanh');
    expect(viPayload.body).toContain('## Việc cần theo dõi');

    const enPayload = buildDailyNotePayload(today, 'en');
    expect(enPayload.title).toBe('Daily Note 2026-12-06');
    expect(enPayload.tags).toEqual(['daily']);
    expect(enPayload.body).toContain("## Today's goals");
    expect(enPayload.body).toContain('## Follow-ups');
  });

  it('renders NoteSlashMenu, NoteWikilinkMenu, callout blocks, and synced checklist badges via SSR', () => {
    const commands: NoteSlashCommandItem[] = NOTE_SLASH_COMMANDS.map((spec) => ({
      ...spec,
      label: spec.id === 'todo' ? 'Danh sách việc' : spec.id,
      description: spec.shortcut,
    }));

    const slashHtml = renderWithIntl(
      'vi',
      <NoteSlashMenu listboxId="slash-test" commands={commands} activeIndex={3} onPick={() => {}} />,
    );
    expect(slashHtml).toContain('data-testid="note-slash-menu"');
    expect(slashHtml).toContain('role="listbox"');
    expect(slashHtml).toContain('data-testid="note-slash-option-h1"');
    expect(slashHtml).toContain('data-testid="note-slash-option-todo"');
    expect(slashHtml).toContain('data-testid="note-slash-option-callout"');
    expect(slashHtml).toContain('data-testid="note-slash-option-table"');
    expect(slashHtml).toContain('data-testid="note-slash-option-code"');
    expect(slashHtml).toContain('data-testid="note-slash-option-wikilink"');

    const wikiHtml = renderWithIntl(
      'vi',
      <NoteWikilinkMenu
        listboxId="wiki-test"
        query="Kế hoạch"
        candidates={[makeNoteSummary({ id: NOTE_ID, title: 'Kế hoạch quý 4' })]}
        activeIndex={0}
        onPick={() => {}}
      />,
    );
    expect(wikiHtml).toContain('data-testid="note-wikilink-menu"');
    expect(wikiHtml).toContain('data-testid="note-wiki-autocomplete"');
    expect(wikiHtml).toContain('data-testid="note-wiki-option"');
    expect(wikiHtml).toContain('Kế hoạch quý 4');

    const md = [
      '> [!NOTE]',
      '> Lưu ý kiểm tra hóa đơn',
      '',
      '> [!WARNING]',
      '> Không chia sẻ mật khẩu',
      '',
      '- [ ] Gửi báo giá',
    ].join('\n');
    const blocks = parseBlocks(md);
    expect(blocks.filter((b) => b.kind === 'callout')).toHaveLength(2);

    const previewHtml = renderToStaticMarkup(
      <Markdown
        text={md}
        calloutLabels={{ note: 'Ghi chú', warning: 'Lưu ý' }}
        onToggleTask={() => {}}
        isTaskSynced={(line) => line.includes('Gửi báo giá')}
        syncedTaskLabel="Đã đồng bộ việc"
      />,
    );
    expect(previewHtml).toContain('data-testid="note-callout"');
    expect(previewHtml).toContain('data-callout-variant="note"');
    expect(previewHtml).toContain('data-callout-variant="warning"');
    expect(previewHtml).toContain('Lưu ý kiểm tra hóa đơn');
    expect(previewHtml).toContain('data-testid="note-task-synced-badge"');
    expect(previewHtml).toContain('Đã đồng bộ việc');
  });

  it('renders 1-click Daily Note action in New dropdown and daily bucket header in vi and en', async () => {
    seedNotesCache('owner', []);
    state.search = { list: 'mine', bucket: 'daily' };

    const viHtml = renderWithIntl('vi', <NotesPage />);
    expect(viHtml).toContain('data-testid="notes-new-menu-btn"');
    expect(viHtml).toContain('data-testid="notes-daily-bucket-header"');
    expect(viHtml).toContain('data-testid="notes-daily-bucket-today-btn"');

    const body = domHarness.installScopedDom();
    for (const [locale, expectedText] of [
      ['vi', 'Nhật ký hôm nay'],
      ['en', "Today's Daily Note"],
    ] as const) {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
              <NotesPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      const newMenuBtn = container.querySelector('[data-testid="notes-new-menu-btn"]')!;
      await act(async () => {
        newMenuBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      const dailyBtn = container.querySelector('[data-testid="notes-daily-today-btn"]');
      expect(dailyBtn).not.toBeNull();
      expect(dailyBtn?.textContent).toContain(expectedText);
      await act(async () => {
        root.unmount();
      });
      container.parentNode?.removeChild(container);
    }
  });
});
