// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15C Slice 1 (#7084, Refs #7083): deterministic Meetings smart bucket, meeting origin badge/banner,
// rich formatMeetingSummaryNote, optional notebook picker, and safe refresh button.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  formatMeetingSummaryNote,
  type Note,
  type NoteSummary,
  type NotebookSummary,
  type NotebooksResponse,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { matchesNotesBucket, type NotesSearch } from '../src/lib/notes.ts';

const NOTE_ID = '11111111-1111-4111-8111-111111111111';
const MEETING_ID = '33333333-3333-4333-8333-333333333333';
const SHARED_NB_ID = '22222222-2222-4222-8222-222222222222';
const PRIVATE_NB_ID = '44444444-4444-4444-8444-444444444444';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  search: {} as NotesSearch,
  modules: Object.keys(MODULE_SCREENS) as string[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: state.modules,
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
    useNotesFocusMode: () => [false, () => undefined] as const,
    useNotesInspectorOpen: () => [false, () => undefined] as const,
    useNotesSidebarExpanded: () => [true, () => undefined] as const,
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
  useLocation: () => ({ pathname: '/o/demo/notes', searchStr: '' }),
  useNavigate: () => () => Promise.resolve(),
}));

const { NotesPage } = await import('../src/routes/notes.tsx');
const { SaveSummaryAsNote, filterNotebooksForMeetingVisibility } = await import('../src/components/meeting-results.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeNotebook(overrides: Partial<NotebookSummary> & { id: string; name: string }): NotebookSummary {
  return {
    authorUserId: 'user-1',
    mine: true,
    editable: true,
    visibility: 'private',
    stackName: null,
    pinned: false,
    sortKey: 'a',
    noteCount: 1,
    revision: 1,
    createdAt: '2026-12-06T01:00:00.000Z',
    updatedAt: '2026-12-06T01:00:00.000Z',
    ...overrides,
  };
}

function makeNoteSummary(overrides: Partial<NoteSummary> & { id: string; title: string }): NoteSummary {
  return {
    authorUserId: 'user-1',
    mine: true,
    notebookId: null,
    sourceMeetingId: null,
    sourceKind: null,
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
    ...makeNoteSummary({
      id: NOTE_ID,
      title: 'Q4 Review',
      sourceMeetingId: MEETING_ID,
      sourceKind: 'summary',
    }),
    body: 'Summary body',
    links: [],
    attachments: [],
    ...overrides,
  };
}

function seedNotesCache(notes: NoteSummary[], openNote?: Note, role: 'owner' | 'member' | 'viewer' = 'owner'): void {
  state.client.clear();
  state.client.setQueryData(['me', 'get'], {
    userId: 'user-1',
    email: 'owner@example.com',
    orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo', role }],
  });
  const notebooksPayload: NotebooksResponse = {
    notebooks: [makeNotebook({ id: SHARED_NB_ID, name: 'Chung', visibility: 'org' })],
    allCount: notes.length,
    unfiledCount: notes.length,
  };
  state.client.setQueryData(['notes', 'notebooks', 'list', {}], notebooksPayload);
  state.client.setQueryData(['notes', 'list', { view: 'mine' }], notes);
  state.client.setQueryData(['notes', 'list', { view: 'mine', limit: 200 }], notes);
  state.client.setQueryData(['notes', 'list', { view: 'shared', limit: 200 }], []);
  if (openNote) {
    state.client.setQueryData(['notes', 'get', { noteId: openNote.id }], openNote);
  }
}

afterEach(() => {
  state.search = {};
  state.client.clear();
});

describe('Wave 15C Slice 1: Rich Meeting Notes Handoff, Meetings Bucket & Safe Refresh (#7084)', () => {
  it('matches meeting-derived notes deterministically in the Meetings bucket regardless of title/tags, while keeping keyword fallback', () => {
    expect(
      matchesNotesBucket({ title: 'Q4 Review', tags: [], sourceMeetingId: MEETING_ID }, 'meetings'),
    ).toBe(true);
    expect(
      matchesNotesBucket({ title: 'Q4 Review', tags: [], sourceMeetingId: null }, 'meetings'),
    ).toBe(false);
    expect(
      matchesNotesBucket({ title: 'Biên bản chốt giá', tags: [], sourceMeetingId: null }, 'meetings'),
    ).toBe(true);
    expect(
      matchesNotesBucket({ title: 'Q4 Review', tags: [], sourceMeetingId: MEETING_ID }, 'daily'),
    ).toBe(false);
  });

  it('formats heldAt and action items checklist in formatMeetingSummaryNote while keeping backwards compatibility', () => {
    const basic = formatMeetingSummaryNote({
      meetingTitle: 'Họp tuần',
      summary: 'Tóm tắt ngắn.',
      decisions: ['Chốt lịch'],
    });
    expect(basic).toEqual({
      title: 'Họp tuần',
      body: 'Tóm tắt ngắn.\n\n## Quyết định\n- Chốt lịch',
    });

    const rich = formatMeetingSummaryNote({
      meetingTitle: 'Họp tuần',
      summary: 'Tóm tắt ngắn.',
      decisions: ['Chốt lịch'],
      heldAt: '2026-12-07T02:30:00.000Z',
      actionItems: [
        { title: 'Gửi báo giá', ownerName: 'Lan', dueOn: '2026-12-10' },
        { title: 'Cập nhật tài liệu', ownerName: null, dueOn: null },
      ],
    });
    expect(rich?.body).toContain('_Thời gian họp: 07/12/2026 09:30_');
    expect(rich?.body).toContain('## Quyết định\n- Chốt lịch');
    expect(rich?.body).toContain('## Công việc cần làm\n- [ ] Gửi báo giá (Lan, 2026-12-10)\n- [ ] Cập nhật tài liệu');

    const richEn = formatMeetingSummaryNote({
      meetingTitle: 'Weekly Sync',
      summary: 'Short recap.',
      decisions: ['Ship Friday'],
      heldAt: '2026-12-07T02:30:00.000Z',
      actionItems: [{ title: 'Send deck', ownerName: 'Minh', dueOn: '2026-12-09' }],
      locale: 'en',
    });
    expect(richEn?.body).toContain('_Meeting time: 07/12/2026 09:30_');
    expect(richEn?.body).toContain('## Decisions\n- Ship Friday');
    expect(richEn?.body).toContain('## Action items\n- [ ] Send deck (Minh, 2026-12-09)');
  });

  it('renders meeting badge in Notes list and linked-meeting banner with jump-back link + refresh button for editable summary notes', () => {
    const summaryNote = makeNote();
    const manualNote = makeNoteSummary({ id: '55555555-5555-4555-8555-555555555555', title: 'Ghi chú thường' });
    state.search = { list: 'mine', note: summaryNote.id };
    seedNotesCache([summaryNote, manualNote], summaryNote, 'owner');

    const htmlVi = renderWithIntl('vi', <NotesPage />);
    expect(htmlVi).toContain('data-testid="note-meeting-badge"');
    expect(htmlVi).toContain('Từ cuộc họp');
    expect(htmlVi).toContain('data-testid="note-meeting-banner"');
    expect(htmlVi).toContain(`href="/o/demo/meetings/${MEETING_ID}"`);
    expect(htmlVi).toContain('data-testid="note-meeting-refresh-btn"');
    expect(htmlVi).toContain('Cập nhật từ biên bản mới');

    // Procedure note shows banner + meeting link but NOT the summary refresh button.
    const procedureNote = makeNote({ sourceKind: 'procedure' });
    seedNotesCache([procedureNote], procedureNote, 'owner');
    const procedureHtml = renderWithIntl('en', <NotesPage />);
    expect(procedureHtml).toContain('data-testid="note-meeting-banner"');
    expect(procedureHtml).toContain('From meeting');
    expect(procedureHtml).toContain(`href="/o/demo/meetings/${MEETING_ID}"`);
    expect(procedureHtml).not.toContain('data-testid="note-meeting-refresh-btn"');

    // Viewer cannot refresh summary note.
    seedNotesCache([summaryNote], summaryNote, 'viewer');
    const viewerHtml = renderWithIntl('en', <NotesPage />);
    expect(viewerHtml).toContain('data-testid="note-meeting-banner"');
    expect(viewerHtml).not.toContain('data-testid="note-meeting-refresh-btn"');
  });

  it('renders optional notebook picker filtered by meeting visibility and refresh button when summary note already exists', () => {
    const notebooks: NotebookSummary[] = [
      makeNotebook({ id: SHARED_NB_ID, name: 'Sổ chung', visibility: 'org', stackName: 'Vận hành' }),
      makeNotebook({ id: PRIVATE_NB_ID, name: 'Sổ riêng', visibility: 'private' }),
    ];

    // Org meeting only offers org-visible notebooks (#6108).
    expect(filterNotebooksForMeetingVisibility(notebooks, 'org').map((n) => n.id)).toEqual([SHARED_NB_ID]);
    // Attendees-only meeting offers both org and own private notebooks.
    expect(filterNotebooksForMeetingVisibility(notebooks, 'attendees').map((n) => n.id)).toEqual([SHARED_NB_ID, PRIVATE_NB_ID]);

    const pickerHtml = renderWithIntl(
      'vi',
      <SaveSummaryAsNote
        meetingId={MEETING_ID}
        visibility="org"
        slug="demo"
        notebooks={notebooks}
      />,
    );
    expect(pickerHtml).toContain('data-testid="save-summary-notebook-select"');
    expect(pickerHtml).toContain('Không chọn sổ tay (mặc định)');
    expect(pickerHtml).toContain('Vận hành / Sổ chung');
    expect(pickerHtml).not.toContain('Sổ riêng');
    expect(pickerHtml).not.toContain('data-testid="refresh-summary-note-btn"');

    // When a summary note already exists, shows the refresh button.
    const existingHtml = renderWithIntl(
      'en',
      <SaveSummaryAsNote
        meetingId={MEETING_ID}
        visibility="org"
        slug="demo"
        initialSavedNoteId={NOTE_ID}
        notebooks={notebooks}
      />,
    );
    expect(existingHtml).toContain('data-testid="refresh-summary-note-btn"');
    expect(existingHtml).toContain('Refresh note from latest minutes');
    expect(existingHtml).not.toContain('data-testid="save-summary-notebook-select"');
  });
});
