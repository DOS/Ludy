// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15H Slice 2 (#7762, Refs #7760): Bidirectional AI Meeting Notes <-> Ludy Notes Hub,
// Prep Notes bridge in Notes & My Work, Live staleness/todos banner, and Meeting-Aware @Vy panel.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  formatMeetingSummaryNote,
  type AgendaEvent,
  type AgendaList,
  type Chapters,
  type MeetingDetail,
  type MeetingListItem,
  type MeetingResults,
  type Note,
  type NoteSummary,
  type NoteVyResults,
  type NoteVyStatus,
  type NotebooksResponse,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildDeterministicMeetingRecap,
  buildMeetingPrepNoteDraft,
  extractUncheckedChecklistItems,
  findExistingMeetingPrepNote,
  isMeetingNoteStale,
} from '../src/lib/notes-meeting-bridge.ts';
import type { MyWorkCalendarItem } from '../src/lib/my-work.ts';
import type { NotesSearch } from '../src/lib/notes.ts';

const NOTE_ID = '11111111-1111-4111-8111-111111111111';
const SAVED_MEETING_ID = '22222222-2222-4222-8222-222222222222';
const UNSAVED_MEETING_ID = '33333333-3333-4333-8333-333333333333';
const AGENDA_EVENT_ID = '44444444-4444-4444-8444-444444444444';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  search: {} as NotesSearch,
  modules: null as string[] | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: state.modules ?? Object.keys(MODULE_SCREENS),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.example.com',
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
  useLocation: () => ({ pathname: '/demo/notes', searchStr: '' }),
  useNavigate: () => () => Promise.resolve(),
}));

const { NotesMeetingsHub } = await import('../src/components/notes-meetings-hub.tsx');
const { NoteVyPanel } = await import('../src/components/note-vy-panel.tsx');
const { MyWorkSplitCalendarRail } = await import('../src/components/my-work-split-calendar-rail.tsx');
const { NotesPage } = await import('../src/routes/notes.tsx');
const { renderLazyToStaticMarkup } = await import('./render-lazy.ts');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function renderLazyWithIntl(locale: 'vi' | 'en', node: ReactNode): Promise<string> {
  return renderLazyToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeMeetingItem(overrides: Partial<MeetingListItem> & { id: string; title: string }): MeetingListItem {
  return {
    language: 'vi',
    visibility: 'org',
    status: 'completed',
    recorderUserId: '55555555-5555-4555-8555-555555555555',
    startedAt: '2026-12-09T02:00:00.000Z',
    endedAt: '2026-12-09T02:45:00.000Z',
    lengthSeconds: 2700,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-08',
    textRetentionDate: '2027-12-09',
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 2,
    createdAt: '2026-12-09T02:00:00.000Z',
    updatedAt: '2026-12-09T02:45:00.000Z',
    labels: [],
    ...overrides,
  };
}

function makeAgendaEvent(overrides: Partial<AgendaEvent> = {}): AgendaEvent {
  return {
    id: AGENDA_EVENT_ID,
    title: 'Họp triển khai khách hàng ABC',
    startsAt: '2026-12-10T03:00:00.000Z',
    endsAt: '2026-12-10T04:00:00.000Z',
    timeZone: DEFAULT_TIME_ZONE,
    joinUrl: null,
    invitees: 3,
    meetingId: null,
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
    createdAt: '2026-12-09T01:00:00.000Z',
    updatedAt: '2026-12-09T02:00:00.000Z',
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    ...makeNoteSummary({
      id: NOTE_ID,
      title: 'Họp chốt kế hoạch Q4',
      sourceMeetingId: SAVED_MEETING_ID,
      sourceKind: 'summary',
    }),
    body: 'Tóm tắt bản cũ.\n\n## Công việc cần làm\n- [ ] Gửi báo giá cho khách\n- [ ] Xác nhận lịch giao hàng',
    links: [],
    attachments: [],
    ...overrides,
  };
}

afterEach(() => {
  state.search = {};
  state.client.clear();
});

describe('notes-meeting-bridge pure helpers (#7762)', () => {
  it('extracts unchecked checklist items linearly, skips checked items & code fences, deduplicates, and caps at 20', () => {
    const manyItems = Array.from({ length: 25 }, (_, i) => `- [ ] Task number ${i + 1}`).join('\n');
    const body = [
      '# Meeting notes',
      '- [x] Already done',
      '- [X] Also done',
      '```markdown',
      '- [ ] Inside code fence should be ignored',
      '```',
      '- [ ]   Gửi   báo giá khách hàng A  ',
      '* [ ] gửi báo giá khách hàng a',
      '* [ ] Chốt hợp đồng trước thứ Sáu',
      manyItems,
    ].join('\n');

    const extracted = extractUncheckedChecklistItems(body);
    expect(extracted[0]).toBe('Gửi báo giá khách hàng A');
    expect(extracted[1]).toBe('Chốt hợp đồng trước thứ Sáu');
    expect(extracted).not.toContain('Already done');
    expect(extracted).not.toContain('Inside code fence should be ignored');
    expect(extracted).toHaveLength(20);
  });

  it('builds structured Vietnamese and English meeting prep note drafts and finds existing matches', () => {
    const viDraft = buildMeetingPrepNoteDraft(
      { title: 'Họp chốt giá Q4', startAt: '2026-12-10T02:30:00.000Z' },
      'vi',
    );
    expect(viDraft.title).toBe('Chuẩn bị họp: Họp chốt giá Q4');
    expect(viDraft.body).toContain('_Thời gian họp: 10/12/2026 09:30_');
    expect(viDraft.body).toContain('## Mục tiêu');
    expect(viDraft.body).toContain('## Nội dung cần chốt');
    expect(viDraft.body).toContain('## Ghi chép & hành động');
    expect(viDraft.body).toContain('- [ ] ');

    const enDraft = buildMeetingPrepNoteDraft(
      { title: 'Q4 Pricing Sync', startAt: '2026-12-10T02:30:00.000Z' },
      'en',
    );
    expect(enDraft.title).toBe('Meeting prep: Q4 Pricing Sync');
    expect(enDraft.body).toContain('_Meeting time: 10/12/2026 09:30_');
    expect(enDraft.body).toContain('## Goals');
    expect(enDraft.body).toContain('## Agenda & key decisions');
    expect(enDraft.body).toContain('## Notes & action items');

    const existing = findExistingMeetingPrepNote(
      [
        makeNoteSummary({ id: 'n-1', title: 'Chuẩn bị họp: Họp chốt giá Q4' }),
        makeNoteSummary({ id: 'n-2', title: 'Ghi chú khác' }),
      ],
      'Họp chốt giá Q4',
    );
    expect(existing?.id).toBe('n-1');
  });

  it('builds deterministic AI-off follow-up recap messages in vi and en, and incorporates Vy draft when passed', () => {
    const note = {
      title: 'Họp triển khai Q4',
      body: [
        '_Thời gian họp: 09/12/2026 09:00_',
        'Đã thống nhất phạm vi giao hàng đợt 1.',
        '',
        '## Quyết định',
        '- Chốt ngày giao hàng 15/12',
        '',
        '## Công việc cần làm',
        '- [ ] Gửi hợp đồng ký số',
        '- [x] Hoàn tất báo giá',
      ].join('\n'),
    };

    const recapVi = buildDeterministicMeetingRecap(note, 'vi');
    expect(recapVi).toContain('Họp triển khai Q4');
    expect(recapVi).toContain('Tóm tắt chính:');
    expect(recapVi).toContain('Đã thống nhất phạm vi giao hàng đợt 1.');
    expect(recapVi).toContain('Quyết định đã chốt:');
    expect(recapVi).toContain('- Chốt ngày giao hàng 15/12');
    expect(recapVi).toContain('Việc cần làm tiếp theo:');
    expect(recapVi).toContain('- Gửi hợp đồng ký số');
    expect(recapVi).not.toContain('Hoàn tất báo giá');

    const recapEn = buildDeterministicMeetingRecap(note, 'en', {
      summary: 'Scope for phase 1 is locked.',
      bullets: ['Delivery set for Dec 15'],
    });
    expect(recapEn).toContain('Key summary (Vy draft):');
    expect(recapEn).toContain('Scope for phase 1 is locked.');
    expect(recapEn).toContain('- Delivery set for Dec 15');
    expect(recapEn).toContain('Next action items:');
  });

  it('detects staleness using normalized whitespace comparison', () => {
    expect(
      isMeetingNoteStale('Tóm tắt   chính.\r\n\r\n## Quyết định\r\n- Chốt giá', 'Tóm tắt chính.\n## Quyết định\n- Chốt giá'),
    ).toBe(false);
    expect(
      isMeetingNoteStale('Tóm tắt bản cũ.', 'Tóm tắt bản mới.\n\n## Mục lục cuộc họp\n- 00:00 Mở đầu'),
    ).toBe(true);
    expect(isMeetingNoteStale('Bất kỳ nội dung nào', '   ')).toBe(false);
  });

  it('formats meeting summary notes with optional chapters in vi and en', () => {
    const formatted = formatMeetingSummaryNote({
      meetingTitle: 'Họp khách hàng',
      summary: 'Chốt điều khoản.',
      decisions: ['Ký hợp đồng'],
      chapters: [{ title: 'Giới thiệu', startMs: 65_000 }],
      locale: 'vi',
    });
    expect(formatted?.body).toContain('## Mục lục cuộc họp\n- 01:05 Giới thiệu');
  });
});

describe('NotesMeetingsHub, live note-meeting-banner, MyWork prep bridge & Meeting-aware NoteVyPanel (#7762)', () => {
  it('renders NotesMeetingsHub strips in vi and en filtering out already-saved meetings', () => {
    const meetings: MeetingListItem[] = [
      makeMeetingItem({ id: SAVED_MEETING_ID, title: 'Cuộc họp đã lưu' }),
      makeMeetingItem({ id: UNSAVED_MEETING_ID, title: 'Cuộc họp mới chưa lưu' }),
    ];
    const agenda: AgendaList = {
      enabled: true,
      events: [makeAgendaEvent()],
    };
    const existingNotes = [
      makeNoteSummary({ id: NOTE_ID, title: 'Cuộc họp đã lưu', sourceMeetingId: SAVED_MEETING_ID, sourceKind: 'summary' }),
    ];

    state.client.setQueryData(['meetings', 'list', { limit: 30 }], meetings);
    state.client.setQueryData(['meetings', 'agenda', 'list', { range: 'upcoming' }], agenda);

    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : en;
      const html = renderWithIntl(
        locale,
        <NotesMeetingsHub
          slug="demo"
          writer={true}
          existingNotes={existingNotes}
          onOpenNote={() => undefined}
        />,
      );
      expect(html).toContain('data-testid="notes-meetings-hub"');
      expect(html).toContain('data-testid="notes-meetings-hub-unsaved"');
      expect(html).toContain('data-testid="notes-meetings-hub-upcoming"');
      expect(html).toContain(`data-testid="notes-hub-save-meeting-${UNSAVED_MEETING_ID}"`);
      expect(html).not.toContain(`data-testid="notes-hub-save-meeting-${SAVED_MEETING_ID}"`);
      expect(html).toContain(messages.notes.meetingsHub.saveToNotes);
      expect(html).toContain(`data-testid="notes-hub-prep-event-${AGENDA_EVENT_ID}"`);
      expect(html).toContain(messages.notes.meetingsHub.createPrepNote);
    }

    // Viewers do not see writer-only hub actions.
    expect(
      renderWithIntl(
        'vi',
        <NotesMeetingsHub
          slug="demo"
          writer={false}
          existingNotes={existingNotes}
          onOpenNote={() => undefined}
        />,
      ),
    ).toBe('');
  });

  it('renders upgraded live note-meeting-banner with meeting meta, linked personal todos pill, and staleness badge', async () => {
    const note = makeNote();
    state.search = { list: 'mine', bucket: 'meetings', note: note.id };
    state.client.setQueryData(['me', 'get'], {
      userId: 'user-1',
      email: 'owner@example.com',
      orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' }],
    });
    const notebooksPayload: NotebooksResponse = { notebooks: [], allCount: 1, unfiledCount: 1 };
    state.client.setQueryData(['notes', 'notebooks', 'list', {}], notebooksPayload);
    state.client.setQueryData(['notes', 'list', { view: 'mine' }], [note]);
    state.client.setQueryData(['notes', 'get', { noteId: note.id }], note);

    const { labels: _meetingLabels, ...meetingBase } = makeMeetingItem({
      id: SAVED_MEETING_ID,
      title: 'Họp chốt kế hoạch Q4',
    });
    const meetingDetail: MeetingDetail = {
      ...meetingBase,
      consentMethod: 'told_at_start',
      consentConfirmedBy: '55555555-5555-4555-8555-555555555555',
      consentConfirmedAt: '2026-12-09T02:00:00.000Z',
      consentNoticeVersion: '2026-11-v1',
      recordingStopReason: null,
      platformTranscriptCut: false,
      readers: [],
      videoRetentionDate: null,
      isRecorder: true,
      minutesTemplate: null,
    };
    const meetingResults: MeetingResults = {
      meetingId: SAVED_MEETING_ID,
      isRecorder: true,
      draft: null,
      published: {
        id: '66666666-6666-4666-8666-666666666666',
        feature: 'meetings.summary',
        stage: 'published',
        summary: 'Tóm tắt bản MỚI ĐÃ CẬP NHẬT.',
        decisions: ['Chốt giá mới'],
        tainted: false,
      },
      items: [],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };
    const chapters: Chapters = {
      meetingId: SAVED_MEETING_ID,
      draft: [],
      published: [
        {
          id: '77777777-7777-4777-8777-777777777777',
          position: 1,
          title: 'Mở đầu',
          startSeconds: 0,
          tainted: false,
        },
      ],
    };
    const todos: TodoSummary[] = [
      {
        id: '88888888-8888-4888-8888-888888888888',
        title: 'Gửi báo giá cho khách',
        status: 'open',
        priority: 2,
        tags: [],
        listId: null,
        sectionId: null,
        dueOn: '2026-12-10',
        dueAt: null,
        dueTime: null,
        deadlineDate: null,
        durationMinutes: null,
        calendarEventId: null,
        timeZone: DEFAULT_TIME_ZONE,
        remindAt: null,
        group: 'today',
        overdue: false,
        steps: { done: 0, total: 0 },
        sourceNoteId: null,
        sourceNote: null,
        sourceMeetingId: SAVED_MEETING_ID,
        sourceActionItemId: null,
        taskId: null,
        recurrence: null,
        seriesId: null,
        tainted: false,
        revision: 1,
        createdAt: '2026-12-09T03:00:00.000Z',
        updatedAt: '2026-12-09T03:00:00.000Z',
        doneAt: null,
        deletedAt: null,
      },
    ];

    state.client.setQueryData(['meetings', 'get', { meetingId: SAVED_MEETING_ID }], meetingDetail);
    state.client.setQueryData(['meetings', 'results', 'get', { meetingId: SAVED_MEETING_ID }], meetingResults);
    state.client.setQueryData(['meetings', 'results', 'chaptersGet', { meetingId: SAVED_MEETING_ID }], chapters);
    state.client.setQueryData(['notes', 'todos', 'list', { view: 'open', limit: 200 }], todos);
    state.client.setQueryData(['meetings', 'list', { limit: 30 }], []);
    state.client.setQueryData(['meetings', 'agenda', 'list', { range: 'upcoming' }], { enabled: true, events: [] });

    const htmlVi = await renderLazyWithIntl('vi', <NotesPage />);
    expect(htmlVi).toContain('data-testid="notes-meetings-hub"');
    expect(htmlVi).toContain('data-testid="note-meeting-meta"');
    expect(htmlVi).toContain('Họp chốt kế hoạch Q4');
    expect(htmlVi).toContain('data-testid="note-meeting-todos-pill"');
    expect(htmlVi).toContain('href="/demo/my-work"');
    expect(htmlVi).toContain('data-testid="note-meeting-stale-badge"');
    expect(htmlVi).toContain(viMessages.notes.meetingOrigin.staleBadge);
  });

  it('renders 1-click meeting prep button on MyWorkSplitCalendarRail for writers only', () => {
    const meetingEvent = makeAgendaEvent();
    const meetingCalendarItem: MyWorkCalendarItem = {
      id: `meeting:${meetingEvent.id}`,
      source: 'meeting',
      kind: 'meeting',
      day: '2026-12-10',
      startTime: '10:00',
      endTime: '11:00',
      startMin: 600,
      endMin: 660,
      durationMinutes: 60,
      title: meetingEvent.title,
      meeting: meetingEvent,
    };

    const writerHtml = renderWithIntl(
      'vi',
      <MyWorkSplitCalendarRail
        day="2026-12-10"
        today="2026-12-10"
        dayHeading="Th 5, 10/12"
        items={[meetingCalendarItem]}
        unscheduledTodos={[]}
        loading={false}
        error={null}
        writer={true}
        vyOpen={false}
        onDayChange={() => undefined}
        onOpenFullCalendar={() => undefined}
        onOpenTodo={() => undefined}
        onOpenTimeblock={() => undefined}
        onQuickSchedule={() => undefined}
        onOpenMeetingPrepNote={() => undefined}
        onOpenVyPlanner={() => undefined}
      />,
    );
    expect(writerHtml).toContain(`data-testid="split-rail-meeting-prep-${AGENDA_EVENT_ID}"`);
    expect(writerHtml).toContain(viMessages.myWork.calendar.meetingPrepButton);

    const viewerHtml = renderWithIntl(
      'en',
      <MyWorkSplitCalendarRail
        day="2026-12-10"
        today="2026-12-10"
        dayHeading="Thu, 10/12"
        items={[meetingCalendarItem]}
        unscheduledTodos={[]}
        loading={false}
        error={null}
        writer={false}
        vyOpen={false}
        onDayChange={() => undefined}
        onOpenFullCalendar={() => undefined}
        onOpenTodo={() => undefined}
        onOpenTimeblock={() => undefined}
        onQuickSchedule={() => undefined}
        onOpenMeetingPrepNote={() => undefined}
        onOpenVyPlanner={() => undefined}
      />,
    );
    expect(viewerHtml).not.toContain(`data-testid="split-rail-meeting-prep-${AGENDA_EVENT_ID}"`);
  });

  it('renders meeting-aware NoteVyPanel checklist-to-todos and follow-up recap in vi and en (AI-off & Vy draft)', () => {
    const meetingNote = makeNote();
    const offStatus: NoteVyStatus = { available: false, reason: 'off', resetOn: null };
    state.client.setQueryData(['notes', 'vyStatus', {}], offStatus);
    state.client.setQueryData(['ai', 'meter'], { aiOn: false, state: 'ok' });

    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : en;
      const html = renderWithIntl(
        locale,
        <NoteVyPanel slug="demo" note={meetingNote} canWrite={true} />,
      );
      expect(html).toContain('data-testid="note-vy-meeting-followup"');
      expect(html).toContain('data-testid="note-vy-checklist-todos"');
      expect(html).toContain('Gửi báo giá cho khách');
      expect(html).toContain('Xác nhận lịch giao hàng');
      expect(html).toContain('data-testid="note-vy-create-checklist-todos-btn"');
      expect(html).toContain('data-testid="note-vy-draft-recap-btn"');
      expect(html).toContain('data-testid="note-vy-recap-box"');
      expect(html).toContain('data-testid="note-vy-copy-recap-btn"');
      expect(html).toContain(messages.notes.vy.meetingFollowup.deterministicBadge);
      expect(html.toLowerCase()).not.toContain(locale === 'vi' ? 'trợ lý' : 'assistant');
    }

    // When a Vy summary result is already loaded, the recap surfaces CoworkerAttribution & AI badge.
    const okStatus: NoteVyStatus = { available: true, reason: null, resetOn: null };
    const vyResults: NoteVyResults = {
      noteId: meetingNote.id,
      summary: {
        state: 'ready',
        runId: '99999999-9999-4999-8999-999999999999',
        noteId: meetingNote.id,
        noteRevision: meetingNote.revision,
        stale: false,
        summary: 'Chốt tiến độ bàn giao tuần này.',
        bullets: ['Gửi báo giá trước 17h'],
        dropped: 0,
        errorCode: null,
      },
      todoSuggest: null,
    };
    state.client.setQueryData(['notes', 'vyStatus', {}], okStatus);
    state.client.setQueryData(['ai', 'meter'], { aiOn: true, state: 'ok' });
    state.client.setQueryData(['notes', 'vyResults', { noteId: meetingNote.id }], vyResults);

    const vyHtml = renderWithIntl('vi', <NoteVyPanel slug="demo" note={meetingNote} canWrite={true} />);
    expect(vyHtml).toContain('data-testid="note-vy-recap-ai-badge"');
    expect(vyHtml).toContain('Chốt tiến độ bàn giao tuần này.');
  });
});
