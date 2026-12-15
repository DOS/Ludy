// SPDX-License-Identifier: AGPL-3.0-only
// Wave 16A Slice 1 (#7872, Refs #7871): expanded slash palette with categories and templates,
// extended markdown formatting and shortcuts, Write/Split/Preview switcher, and NoteSelectionBar.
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
import { NoteSelectionBar, computeSelectionStats } from '../src/components/note-selection-bar.tsx';
import { NoteSlashMenu } from '../src/components/note-slash-menu.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { applyFormat, shortcutFormat, type TextEdit } from '../src/lib/markdown-edit.ts';
import {
  NOTE_SLASH_CATEGORIES,
  NOTE_SLASH_COMMANDS,
  applySlashCommand,
  filterSlashCommands,
  type NoteSlashCommandItem,
} from '../src/lib/note-editor-commands.ts';
import { clearPendingNotesNav } from '../src/lib/notes-nav-prefs.ts';
import type { NotesSearch } from '../src/lib/notes.ts';

const NOTE_ID = '11111111-1111-4111-8111-111111111111';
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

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

function marked(text: string): TextEdit {
  const start = text.indexOf('‹');
  const end = text.indexOf('›') - 1;
  return { value: text.replace('‹', '').replace('›', ''), start, end };
}

const show = (e: TextEdit) => `${e.value.slice(0, e.start)}‹${e.value.slice(e.start, e.end)}›${e.value.slice(e.end)}`;
const apply = (text: string, format: Parameters<typeof applyFormat>[1]) => show(applyFormat(marked(text), format));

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
    createdAt: '2026-12-10T01:00:00.000Z',
    updatedAt: '2026-12-10T02:00:00.000Z',
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    ...makeNoteSummary({ id: NOTE_ID, title: 'Ghi chú sản phẩm' }),
    body: 'Nội dung mẫu cho biên bản họp',
    links: [],
    attachments: [],
    ...overrides,
  };
}

function seedNotesCache(note: Note = makeNote()): void {
  state.client.clear();
  state.client.setQueryData(['me', 'get'], {
    userId: 'user-1',
    email: 'owner@example.com',
    orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' }],
  });
  const notebooks: NotebooksResponse = {
    notebooks: [],
    allCount: 1,
    unfiledCount: 1,
  };
  state.client.setQueryData(['notes', 'notebooks', 'list', {}], notebooks);
  state.client.setQueryData(['notes', 'list', { view: 'mine' }], [note]);
  state.client.setQueryData(['notes', 'list', { view: 'shared' }], []);
  state.client.setQueryData(['notes', 'get', { noteId: note.id }], note);
}

afterEach(async () => {
  await domHarness.teardownScopedDom();
  clearPendingNotesNav();
  state.search = {};
  state.searchStr = '';
});

describe('Wave 16A Slice 1 (#7872): expanded slash palette, formatting shortcuts, split view, and selection bar', () => {
  it('filters all expanded slash commands with Vietnamese diacritic folding and English keywords', () => {
    const items: NoteSlashCommandItem[] = NOTE_SLASH_COMMANDS.map((spec) => ({
      ...spec,
      label: viMessages.notes.slashMenu.commands[spec.id].label,
      description: viMessages.notes.slashMenu.commands[spec.id].description,
    }));

    expect(NOTE_SLASH_COMMANDS).toHaveLength(17);
    expect(NOTE_SLASH_CATEGORIES).toEqual(['blocks', 'format', 'templates']);

    expect(filterSlashCommands('gạch đầu dòng', items).map((c) => c.id)).toContain('bullet');
    expect(filterSlashCommands('so thu tu', items).map((c) => c.id)).toContain('numbered');
    expect(filterSlashCommands('trích dẫn', items).map((c) => c.id)).toContain('quote');
    expect(filterSlashCommands('ngan cach', items).map((c) => c.id)).toContain('divider');
    expect(filterSlashCommands('hôm nay', items).map((c) => c.id)).toContain('date');
    expect(filterSlashCommands('in nghieng', items).map((c) => c.id)).toContain('italic');
    expect(filterSlashCommands('noi dong', items).map((c) => c.id)).toContain('codeInline');
    expect(filterSlashCommands('biên bản', items).map((c) => c.id)).toContain('meetingBrief');
    expect(filterSlashCommands('quy trinh', items).map((c) => c.id)).toContain('sopSteps');
    expect(filterSlashCommands('hr', items).map((c) => c.id)).toContain('divider');
    expect(filterSlashCommands('sop', items).map((c) => c.id)).toContain('sopSteps');
  });

  it('inserts every new slash command snippet with accurate caret placement and deterministic date', () => {
    expect(applySlashCommand('/bullet', 0, 7, 'bullet')).toEqual({ value: '- ', caret: 2 });
    expect(applySlashCommand('/numbered', 0, 9, 'numbered')).toEqual({ value: '1. ', caret: 3 });
    expect(applySlashCommand('/quote', 0, 6, 'quote')).toEqual({ value: '> ', caret: 2 });
    expect(applySlashCommand('A/divider', 1, 9, 'divider')).toEqual({ value: 'A\n---\n\n', caret: 7 });
    expect(applySlashCommand('/italic', 0, 7, 'italic')).toEqual({ value: '**', caret: 1 });
    expect(applySlashCommand('/codeInline', 0, 11, 'codeInline')).toEqual({ value: '``', caret: 1 });

    expect(applySlashCommand('/date', 0, 5, 'date', { today: '2026-12-10', locale: 'vi' })).toEqual({
      value: '10/12/2026',
      caret: 10,
    });
    expect(applySlashCommand('/date', 0, 5, 'date', { today: '2026-12-10', locale: 'en' })).toEqual({
      value: '2026-12-10',
      caret: 10,
    });

    const viMeeting = applySlashCommand('/meeting', 0, 8, 'meetingBrief', { locale: 'vi' });
    expect(viMeeting.value).toContain('## Biên bản họp nhanh');
    expect(viMeeting.value).toContain('- Mục tiêu: ');
    expect(viMeeting.value).toContain('- Quyết định: ');
    expect(viMeeting.value).toContain('- Việc cần làm:');
    expect(viMeeting.value.slice(0, viMeeting.caret)).toBe('## Biên bản họp nhanh\n- Mục tiêu: ');

    const enMeeting = applySlashCommand('/meeting', 0, 8, 'meetingBrief', { locale: 'en' });
    expect(enMeeting.value).toContain('## Quick meeting brief');
    expect(enMeeting.value.slice(0, enMeeting.caret)).toBe('## Quick meeting brief\n- Goal: ');

    const viSop = applySlashCommand('/sop', 0, 4, 'sopSteps', { locale: 'vi' });
    expect(viSop.value).toContain('## Quy trình SOP');
    expect(viSop.value).toContain('- Mục đích: ');
    expect(viSop.value).toContain('- Các bước thực hiện:');
    expect(viSop.value).toContain('- Lưu ý: ');
    expect(viSop.value.slice(0, viSop.caret)).toBe('## Quy trình SOP\n- Mục đích: ');

    const enSop = applySlashCommand('/sop', 0, 4, 'sopSteps', { locale: 'en' });
    expect(enSop.value).toContain('## SOP checklist');
    expect(enSop.value.slice(0, enSop.caret)).toBe('## SOP checklist\n- Purpose: ');
  });

  it('supports italic, inline code, quote, and hr formats plus Ctrl/Cmd+I and Ctrl/Cmd+E shortcuts', () => {
    expect(apply('Gọi ‹khách› trước 15h', 'italic')).toBe('Gọi *‹khách›* trước 15h');
    expect(apply('Gọi *‹khách›* trước 15h', 'italic')).toBe('Gọi ‹khách› trước 15h');
    // Wrapping already-bold text in italic produces ***bold+italic***, and toggling italic off restores **bold**.
    expect(apply('Gọi **‹khách›** nhé', 'italic')).toBe('Gọi ***‹khách›*** nhé');
    expect(apply('Gọi ***‹khách›*** nhé', 'italic')).toBe('Gọi **‹khách›** nhé');
    expect(apply('Gọi ‹›', 'italic')).toBe('Gọi *‹›*');

    expect(apply('Chạy ‹pnpm lint› ngay', 'code')).toBe('Chạy `‹pnpm lint›` ngay');
    expect(apply('Chạy `‹pnpm lint›` ngay', 'code')).toBe('Chạy ‹pnpm lint› ngay');
    expect(apply('Chạy ‹`pnpm lint`› ngay', 'code')).toBe('Chạy ‹pnpm lint› ngay');
    expect(apply('Chạy ‹›', 'code')).toBe('Chạy `‹›`');

    expect(apply('một\nh‹ai\nba›\nbốn', 'quote')).toBe('một\n‹> hai\n> ba›\nbốn');
    expect(apply('‹> hai\n> ba›', 'quote')).toBe('‹hai\nba›');
    expect(apply('Ghi ch‹›ú', 'quote')).toBe('> Ghi ch‹›ú');
    expect(apply('> Ghi ch‹›ú', 'quote')).toBe('Ghi ch‹›ú');

    expect(apply('Phần 1‹›Phần 2', 'hr')).toBe('Phần 1\n---\n\n‹›Phần 2');

    const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; code: string }> = {}) =>
      shortcutFormat({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });

    expect(key('i', { ctrlKey: true })).toBe('italic');
    expect(key('I', { metaKey: true, code: 'KeyI' })).toBe('italic');
    expect(key('e', { ctrlKey: true })).toBe('code');
    expect(key('E', { metaKey: true, code: 'KeyE' })).toBe('code');
    expect(key('i', { ctrlKey: true, shiftKey: true })).toBeNull();
    expect(key('e', { ctrlKey: true, altKey: true })).toBeNull();
  });

  it('renders categorized NoteSlashMenu with flat keyboard indices and preserves all option testids', () => {
    const commands: NoteSlashCommandItem[] = NOTE_SLASH_COMMANDS.map((spec) => ({
      ...spec,
      label: viMessages.notes.slashMenu.commands[spec.id].label,
      description: viMessages.notes.slashMenu.commands[spec.id].description,
    }));

    const viHtml = renderWithIntl(
      'vi',
      <NoteSlashMenu listboxId="slash-16a" commands={commands} activeIndex={12} onPick={() => {}} />,
    );
    expect(viHtml).toContain('data-testid="note-slash-category-blocks"');
    expect(viHtml).toContain('data-testid="note-slash-category-format"');
    expect(viHtml).toContain('data-testid="note-slash-category-templates"');
    expect(viHtml).toContain('Cấu trúc');
    expect(viHtml).toContain('Định dạng');
    expect(viHtml).toContain('Mẫu nhanh');
    expect(viHtml).toContain('data-testid="note-slash-option-bullet"');
    expect(viHtml).toContain('data-testid="note-slash-option-meetingBrief"');
    expect(viHtml).toContain('data-testid="note-slash-option-sopSteps"');
    expect(viHtml).toContain('id="slash-16a-opt-12"');
    expect(viHtml).toContain('aria-selected="true"');

    const enHtml = renderWithIntl(
      'en',
      <NoteSlashMenu listboxId="slash-16a-en" commands={commands} activeIndex={0} onPick={() => {}} />,
    );
    expect(enHtml).toContain('Blocks');
    expect(enHtml).toContain('Format');
    expect(enHtml).toContain('Quick templates');
  });

  it('renders NoteSelectionBar only for non-empty selections with stats, actions, extraActions slot, and zero native titles', () => {
    expect(computeSelectionStats('Gửi báo giá khách hàng')).toEqual({ words: 5, chars: 22 });
    expect(computeSelectionStats('   ')).toEqual({ words: 0, chars: 3 });

    const emptyHtml = renderWithIntl(
      'vi',
      <NoteSelectionBar selectedText="" canMakeTodo onFormat={() => {}} onMakeTodo={() => {}} />,
    );
    expect(emptyHtml).toBe('');

    const html = renderWithIntl(
      'vi',
      <NoteSelectionBar
        selectedText="Gửi báo giá khách hàng"
        canMakeTodo
        onFormat={() => {}}
        onMakeTodo={() => {}}
        extraActions={<span data-testid="vy-slot">Vy</span>}
      />,
    );
    expect(html).toContain('data-testid="note-selection-bar"');
    expect(html).toContain('role="toolbar"');
    expect(html).toContain('data-testid="note-selection-count"');
    expect(html).toContain('5 từ · 22 ký tự');
    expect(html).toContain('data-testid="note-selection-format-bold"');
    expect(html).toContain('data-testid="note-selection-format-italic"');
    expect(html).toContain('data-testid="note-selection-format-code"');
    expect(html).toContain('data-testid="note-selection-format-quote"');
    expect(html).toContain('data-testid="note-selection-make-todo"');
    expect(html).toContain('Tạo việc cá nhân');
    expect(html).toContain('data-testid="vy-slot"');
    expect(html).not.toContain(' title="');

    const enHtml = renderWithIntl(
      'en',
      <NoteSelectionBar selectedText="Send client quote" canMakeTodo={false} onFormat={() => {}} />,
    );
    expect(enHtml).toContain('3 words · 17 chars');
    expect(enHtml).not.toContain('data-testid="note-selection-make-todo"');
  });

  it('reveals Write / Split / Preview mode switcher behind Aa format toggle in NotesPage for editable notes', async () => {
    seedNotesCache();
    state.search = { list: 'mine', note: NOTE_ID };

    // Format bar stays collapsed by default behind Aa toggle.
    const defaultVi = renderWithIntl('vi', <NotesPage />);
    expect(defaultVi).toContain('data-testid="note-format-toggle"');
    expect(defaultVi).not.toContain('data-testid="note-mode-write"');

    const body = domHarness.installScopedDom();
    for (const [locale, labels] of [
      ['vi', ['Viết', 'Chia đôi', 'Xem trước']],
      ['en', ['Write', 'Split', 'Preview']],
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
      const toggleBtn = container.querySelector('[data-testid="note-format-toggle"]')!;
      await act(async () => {
        toggleBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      const writeBtn = container.querySelector('[data-testid="note-mode-write"]');
      const splitBtn = container.querySelector('[data-testid="note-mode-split"]');
      const previewBtn = container.querySelector('[data-testid="note-mode-preview"]');
      expect(writeBtn?.textContent).toContain(labels[0]);
      expect(splitBtn?.textContent).toContain(labels[1]);
      expect(previewBtn?.textContent).toContain(labels[2]);
      await act(async () => {
        root.unmount();
      });
      container.parentNode?.removeChild(container);
    }
  });

  it('maintains exact EN/VI i18n key parity for all Wave 16A Slice 1 keys', () => {
    expect(Object.keys(viMessages.notes.slashMenu.categories).sort()).toEqual(
      Object.keys(en.notes.slashMenu.categories).sort(),
    );
    expect(Object.keys(viMessages.notes.slashMenu.commands).sort()).toEqual(
      Object.keys(en.notes.slashMenu.commands).sort(),
    );
    expect(Object.keys(viMessages.notes.toolbar).sort()).toEqual(
      Object.keys(en.notes.toolbar).sort(),
    );
    expect(Object.keys(viMessages.notes.editorMode).sort()).toEqual(
      Object.keys(en.notes.editorMode).sort(),
    );
    expect(Object.keys(viMessages.notes.selectionBar).sort()).toEqual(
      Object.keys(en.notes.selectionBar).sort(),
    );
    expect(Object.keys(viMessages.notes.selectionBar.actions).sort()).toEqual(
      Object.keys(en.notes.selectionBar.actions).sort(),
    );
    expect(typeof viMessages.notes.split).toBe('string');
    expect(typeof en.notes.split).toBe('string');
  });
});
