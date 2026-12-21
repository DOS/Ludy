// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for NotesMeetingsHub and OpenItemLine (#11355):
// - Synchronous ref submit locks + monotonic request IDs + (originSlug, originEpoch) settlement fencing
// - Safe meeting.visibility normalization ('org' | 'private') instead of unchecked casts
// - Org-switch teardown (resets mutations, errors, spinners, locks, and closes LazyNoteTranscriptDialog)
// - Fenced LazyNoteTranscriptDialog onCreated / onOpenNote callbacks (preserving React.lazy)
// - Explicit non-MODULE_OFF query error alerts with 44 px mobile Retry controls
// - Safe ISO date/dateTime formatting and C0/C1/BiDi/zero-width/lone-surrogate/NFC text sanitization
// - Mobile 44 px meeting <Link> targets, role="alert" mutation errors, AI-off & zero coworker chat surfaces
// - OpenItemLine taskStatus allowlist, blank/invisible assigneeSeat fallback, text sanitization, and single briefItemDue call
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  type AgendaEvent,
  type AgendaList,
  type MeetingListItem,
  type NoteSummary,
  type NotebookSummary,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import type { NoteTranscriptDialogCreatedResult } from '../src/components/notes/note-transcript-dialog.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1_ID = '11111111-1111-4111-8111-111111111111';
const MEETING_2_ID = '22222222-2222-4222-8222-222222222222';
const EVENT_1_ID = '33333333-3333-4333-8333-333333333333';
const EVENT_2_ID = '44444444-4444-4444-8444-444444444444';
const NOTE_1_ID = '55555555-5555-4555-8555-555555555555';
const NOTE_2_ID = '66666666-6666-4666-8666-666666666666';
const NB_ORG_ID = '77777777-7777-4777-8777-777777777777';
const NB_PRIVATE_ID = '88888888-8888-4888-8888-888888888888';
const USER_1_ID = '99999999-9999-4999-8999-999999999999';
const ITEM_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface CapturedTranscriptDialogProps {
  open: boolean;
  slug: string;
  onOpenChange: (next: boolean) => void;
  onCreated?: (res: NoteTranscriptDialogCreatedResult) => void;
  onOpenNote?: (noteId: string, opts?: { visibility?: 'org' | 'private'; notebookId?: string | null }) => void;
}

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  liveOrgSlug: 'org-a' as string | null,
  meetingsInstalled: true,
  formatMode: 'normal' as 'normal' | 'throw' | 'invalid-string',
  meetingsListCalls: 0,
  meetingsListImpl: null as null | (() => Promise<MeetingListItem[]>),
  agendaListCalls: 0,
  agendaListImpl: null as null | (() => Promise<AgendaList>),
  fromMeetingSummaryCalls: [] as Array<{ slug: string; input: Record<string, unknown> }>,
  fromMeetingSummaryImpl: null as null | ((slug: string, input: Record<string, unknown>) => Promise<{ noteId: string }>),
  notesCreateCalls: [] as Array<{ slug: string; input: Record<string, unknown> }>,
  notesCreateImpl: null as null | ((slug: string, input: Record<string, unknown>) => Promise<{ noteId: string }>),
  refreshNotesSpy: vi.fn(() => Promise.resolve()),
  toastSpy: vi.fn(() => 1),
  transcriptDialogProps: null as CapturedTranscriptDialogProps | null,
  members: [] as Array<{ userId: string; displayName: string | null; email: string }>,
  briefItemDueCalls: 0,
}));

vi.mock('@ludy/kernel-contract', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ludy/kernel-contract')>();
  return {
    ...actual,
    briefItemDue: (item: Parameters<typeof actual.briefItemDue>[0]) => {
      state.briefItemDueCalls += 1;
      return actual.briefItemDue(item);
    },
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS).filter((m) => m !== 'meetings' || state.meetingsInstalled),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (...args: unknown[]) => state.toastSpy(...(args as [])),
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  refreshNotes: () => state.refreshNotesSpy(),
}));

vi.mock('../src/components/conversation-inbox.tsx', () => ({
  useMe: () => ({
    userId: USER_1_ID,
    orgSlug: state.liveOrgSlug,
    members: state.members,
    canWrite: true,
    canWriteDirect: true,
    isAdmin: true,
  }),
}));

vi.mock('../src/components/notes/note-transcript-dialog.tsx', async () => {
  const React = await import('react');
  return {
    NoteTranscriptDialog: (props: CapturedTranscriptDialogProps) => {
      state.transcriptDialogProps = props;
      return props.open
        ? React.createElement(
            'div',
            { 'data-testid': 'mock-transcript-dialog', 'data-slug': props.slug },
            'MockTranscriptDialog',
          )
        : null;
    },
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (value: string | null | undefined) => {
      if (state.formatMode === 'throw') throw new RangeError('Invalid time value');
      if (state.formatMode === 'invalid-string') return 'Invalid Date';
      return value ? `fmt-date:${value.slice(0, 10)}` : '';
    },
    dateTime: (value: string | null | undefined) => {
      if (state.formatMode === 'throw') throw new RangeError('Invalid time value');
      if (state.formatMode === 'invalid-string') return 'Invalid Date';
      return value ? `fmt-dt:${value.slice(0, 16)}` : '';
    },
    number: (v: number | bigint | string) => String(v),
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, retryDelay: 0, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });

  const makeOrgClient = (orgSlug: string) => ({
    notes: {
      fromMeetingSummary: (input: Record<string, unknown>) => {
        state.fromMeetingSummaryCalls.push({ slug: orgSlug, input });
        if (state.fromMeetingSummaryImpl) return state.fromMeetingSummaryImpl(orgSlug, input);
        return Promise.resolve({ noteId: NOTE_1_ID });
      },
      create: (input: Record<string, unknown>) => {
        state.notesCreateCalls.push({ slug: orgSlug, input });
        if (state.notesCreateImpl) return state.notesCreateImpl(orgSlug, input);
        return Promise.resolve({ noteId: NOTE_2_ID });
      },
    },
  });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const queryKey = opts && 'input' in opts ? [...path, opts.input] : path;
            return {
              queryKey,
              queryFn: async () => {
                if (route === 'meetings.list') {
                  state.meetingsListCalls += 1;
                  if (state.meetingsListImpl) return state.meetingsListImpl();
                  return [];
                }
                if (route === 'meetings.agenda.list') {
                  state.agendaListCalls += 1;
                  if (state.agendaListImpl) return state.agendaListImpl();
                  return { enabled: true, events: [] } satisfies AgendaList;
                }
                return Promise.reject(new Error(`Unexpected query: ${route}`));
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: (slug: string) => makeOrgClient(slug),
    queryClient: state.client,
    getCurrentOrg: () => state.liveOrgSlug,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e ?? '')),
  };
});

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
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
      const href = to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '');
      return createElement('a', { href, ...rest }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  NotesMeetingsHub,
  formatSafeHubTimestamp,
  sanitizeHubDisplayText,
} = await import('../src/components/notes-meetings-hub.tsx');
const { OpenItemLine, sanitizeOpenItemText } = await import('../src/components/meeting-open-item.tsx');

function makeMeeting(overrides: Partial<MeetingListItem> & { id: string; title: string }): MeetingListItem {
  return {
    language: 'vi',
    visibility: 'org',
    status: 'completed',
    recorderUserId: USER_1_ID,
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

function makeEvent(overrides: Partial<AgendaEvent> = {}): AgendaEvent {
  return {
    id: EVENT_1_ID,
    title: 'Họp triển khai Q4',
    startsAt: '2026-12-10T03:00:00.000Z',
    endsAt: '2026-12-10T04:00:00.000Z',
    timeZone: DEFAULT_TIME_ZONE,
    joinUrl: null,
    invitees: 2,
    meetingId: null,
    ...overrides,
  };
}

function makeNotebook(overrides: Partial<NotebookSummary> & { id: string; name: string }): NotebookSummary {
  return {
    authorUserId: USER_1_ID,
    mine: true,
    editable: true,
    visibility: 'org',
    stackName: null,
    pinned: false,
    sortKey: 'a0',
    noteCount: 0,
    revision: 1,
    createdAt: '2026-12-09T01:00:00.000Z',
    updatedAt: '2026-12-09T01:00:00.000Z',
    ...overrides,
  };
}

function makeOpenItem(overrides: Partial<SeriesOpenItem> = {}): SeriesOpenItem {
  return {
    id: ITEM_1_ID,
    title: 'Gửi báo giá khách hàng',
    who: 'Minh',
    whoUserId: null,
    assigneeSeat: 'Trưởng nhóm kinh doanh',
    when: 'Thứ Sáu',
    whenDate: '2026-12-18',
    assigned: true,
    taskStatus: 'in_progress',
    due: null,
    ...overrides,
  };
}

function clickNode(node: FakeDomNode | null) {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('NotesMeetingsHub & OpenItemLine hardening (#11355)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.liveOrgSlug = 'org-a';
    state.meetingsInstalled = true;
    state.formatMode = 'normal';
    state.meetingsListCalls = 0;
    state.meetingsListImpl = null;
    state.agendaListCalls = 0;
    state.agendaListImpl = null;
    state.fromMeetingSummaryCalls = [];
    state.fromMeetingSummaryImpl = null;
    state.notesCreateCalls = [];
    state.notesCreateImpl = null;
    state.refreshNotesSpy.mockReset();
    state.toastSpy.mockReset();
    state.transcriptDialogProps = null;
    state.members = [];
    state.briefItemDueCalls = 0;

    const store = new Map<string, string>();
    const g = globalThis as unknown as Record<string, unknown>;
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    g.dispatchEvent = () => true;
    g.window = globalThis;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    const g = globalThis as unknown as Record<string, unknown>;
    delete g.localStorage;
    delete g.dispatchEvent;
    delete g.window;
  });

  async function mountNode(locale: 'vi' | 'en', element: ReactNode) {
    const body = domHarness.installScopedDom();
    const docRecord = globalThis.document as unknown as Record<string, unknown>;
    docRecord.oninput = null;
    docRecord.onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (nextElement: ReactNode) => {
      // Flush mount and passive effects first so TanStack Query observers start fetching before we await retry timers.
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
              {nextElement}
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };
    await render(element);
    return { container, render };
  }

  it('prevents duplicate RPCs on rapid double-clicks for Save to Notes and Create Prep Note, and normalizes meeting.visibility', async () => {
    const summaryDeferred = createDeferred<{ noteId: string }>();
    const prepDeferred = createDeferred<{ noteId: string }>();
    state.meetingsListImpl = async () => [
      makeMeeting({
        id: MEETING_1_ID,
        title: 'Cuộc họp riêng tư',
        visibility: 'attendees',
      }),
    ];
    state.agendaListImpl = async () => ({
      enabled: true,
      events: [makeEvent({ id: EVENT_1_ID, title: 'Họp tuần sản phẩm' })],
    });
    state.fromMeetingSummaryImpl = () => summaryDeferred.promise;
    state.notesCreateImpl = () => prepDeferred.promise;

    const onOpenNote = vi.fn();
    const notebooks = [makeNotebook({ id: NB_PRIVATE_ID, name: 'Sổ riêng tư', visibility: 'private' })];
    const { container } = await mountNode(
      'vi',
      <NotesMeetingsHub
        slug="org-a"
        writer={true}
        existingNotes={[]}
        notebooks={notebooks}
        defaultNotebookId={NB_PRIVATE_ID}
        onOpenNote={onOpenNote}
      />,
    );

    const saveBtn = container.querySelector(`[data-testid="notes-hub-save-meeting-${MEETING_1_ID}"]`);
    const prepBtn = container.querySelector(`[data-testid="notes-hub-prep-event-${EVENT_1_ID}"]`);
    expect(saveBtn).not.toBeNull();
    expect(prepBtn).not.toBeNull();

    // Two synchronous clicks before React re-renders must issue at most ONE RPC each.
    await act(async () => {
      clickNode(saveBtn);
      clickNode(saveBtn);
      clickNode(prepBtn);
      clickNode(prepBtn);
      await flushMicrotasks();
    });

    expect(state.fromMeetingSummaryCalls).toHaveLength(1);
    expect(state.fromMeetingSummaryCalls[0]).toEqual({
      slug: 'org-a',
      input: {
        meetingId: MEETING_1_ID,
        includeHeldAt: true,
        notebookId: NB_PRIVATE_ID,
      },
    });
    expect(state.notesCreateCalls).toHaveLength(1);
    expect(state.notesCreateCalls[0]!.slug).toBe('org-a');

    await act(async () => {
      summaryDeferred.resolve({ noteId: NOTE_1_ID });
      prepDeferred.resolve({ noteId: NOTE_2_ID });
      await flushMicrotasks();
    });

    // 'attendees' must be normalized to 'private', never cast as 'attendees'.
    expect(onOpenNote).toHaveBeenCalledWith(NOTE_1_ID, {
      visibility: 'private',
      notebookId: NB_PRIVATE_ID,
    });
    expect(onOpenNote).toHaveBeenCalledWith(NOTE_2_ID, {
      visibility: 'private',
      notebookId: NB_PRIVATE_ID,
    });
    expect(state.refreshNotesSpy).toHaveBeenCalledTimes(2);
  });

  it('tears down errors, locks, spinners, and transcript dialog on org switch, and fences stale settlement and transcript callbacks', async () => {
    const orgASaveDeferred = createDeferred<{ noteId: string }>();
    const orgBSaveDeferred = createDeferred<{ noteId: string }>();
    const orgAPrepDeferred = createDeferred<{ noteId: string }>();

    state.meetingsListImpl = async () =>
      state.liveOrgSlug === 'org-a'
        ? [makeMeeting({ id: MEETING_1_ID, title: 'Họp Org A', visibility: 'org' })]
        : [makeMeeting({ id: MEETING_2_ID, title: 'Họp Org B', visibility: 'org' })];
    state.agendaListImpl = async () => ({
      enabled: true,
      events: [
        makeEvent({
          id: state.liveOrgSlug === 'org-a' ? EVENT_1_ID : EVENT_2_ID,
          title: state.liveOrgSlug === 'org-a' ? 'Lịch Org A' : 'Lịch Org B',
        }),
      ],
    });
    state.fromMeetingSummaryImpl = (orgSlug) =>
      orgSlug === 'org-a' ? orgASaveDeferred.promise : orgBSaveDeferred.promise;
    state.notesCreateImpl = () => orgAPrepDeferred.promise;

    const onOpenNote = vi.fn();
    const onTranscriptNoteCreated = vi.fn();

    const { container, render } = await mountNode(
      'vi',
      <NotesMeetingsHub
        slug="org-a"
        writer={true}
        existingNotes={[]}
        onOpenNote={onOpenNote}
        onTranscriptNoteCreated={onTranscriptNoteCreated}
      />,
    );

    // Open transcript dialog and start save + prep in org-a.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-hub-transcript-import-btn"]'));
      clickNode(container.querySelector(`[data-testid="notes-hub-save-meeting-${MEETING_1_ID}"]`));
      clickNode(container.querySelector(`[data-testid="notes-hub-prep-event-${EVENT_1_ID}"]`));
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="mock-transcript-dialog"]')).not.toBeNull();
    const staleDialogCallbacks = state.transcriptDialogProps;
    expect(staleDialogCallbacks).not.toBeNull();

    // Switch to org-b and bump cache epoch.
    state.liveOrgSlug = 'org-b';
    state.client.clear();
    await render(
      <NotesMeetingsHub
        slug="org-b"
        writer={true}
        existingNotes={[]}
        onOpenNote={onOpenNote}
        onTranscriptNoteCreated={onTranscriptNoteCreated}
      />,
    );

    // Transcript dialog must close on org switch.
    expect(container.querySelector('[data-testid="mock-transcript-dialog"]')).toBeNull();

    // Locks must be cleared so org-b can immediately start its own save.
    const orgBSaveBtn = container.querySelector(`[data-testid="notes-hub-save-meeting-${MEETING_2_ID}"]`);
    expect(orgBSaveBtn).not.toBeNull();
    expect(orgBSaveBtn!.getAttribute('disabled')).toBeNull();

    await act(async () => {
      clickNode(orgBSaveBtn);
      await flushMicrotasks();
    });
    expect(state.fromMeetingSummaryCalls).toHaveLength(2);
    expect(orgBSaveBtn!.getAttribute('disabled')).not.toBeNull();

    // Settle stale org-a save (resolve), stale org-a prep (reject), and stale transcript callback.
    await act(async () => {
      orgASaveDeferred.resolve({ noteId: NOTE_1_ID });
      orgAPrepDeferred.reject(new Error('Org A prep failed'));
      staleDialogCallbacks?.onCreated?.({
        noteId: NOTE_1_ID,
        visibility: 'private',
        notebookId: null,
        projectId: null,
        createdCount: 0,
        taskTarget: 'todo',
      });
      staleDialogCallbacks?.onOpenNote?.(NOTE_1_ID, { visibility: 'private', notebookId: null });
      await flushMicrotasks();
    });

    // Stale org-a callbacks must NEVER open notes, toast, refresh, show errors, or clear org-b's spinner/lock.
    expect(onOpenNote).not.toHaveBeenCalled();
    expect(onTranscriptNoteCreated).not.toHaveBeenCalled();
    expect(state.toastSpy).not.toHaveBeenCalled();
    expect(state.refreshNotesSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="notes-meetings-hub-save-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="notes-meetings-hub-prep-error"]')).toBeNull();
    expect(orgBSaveBtn!.getAttribute('disabled')).not.toBeNull();

    // Now resolve org-b save and verify it completes cleanly.
    await act(async () => {
      orgBSaveDeferred.resolve({ noteId: NOTE_2_ID });
      await flushMicrotasks();
    });
    expect(onOpenNote).toHaveBeenCalledTimes(1);
    expect(onOpenNote).toHaveBeenCalledWith(NOTE_2_ID, { visibility: 'org', notebookId: null });
    expect(orgBSaveBtn!.getAttribute('disabled')).toBeNull();
  });

  it('fences LazyNoteTranscriptDialog onCreated on cache epoch bump while allowing same-org same-epoch callbacks', async () => {
    const onOpenNote = vi.fn();
    const onTranscriptNoteCreated = vi.fn();

    const { container } = await mountNode(
      'vi',
      <NotesMeetingsHub
        slug="org-a"
        writer={true}
        existingNotes={[]}
        onOpenNote={onOpenNote}
        onTranscriptNoteCreated={onTranscriptNoteCreated}
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-hub-transcript-import-btn"]'));
      await flushMicrotasks();
    });

    const dialogProps = state.transcriptDialogProps;
    expect(dialogProps).not.toBeNull();

    const payload: NoteTranscriptDialogCreatedResult = {
      noteId: NOTE_1_ID,
      visibility: 'private',
      notebookId: null,
      projectId: null,
      createdCount: 1,
      taskTarget: 'todo',
    };

    // Same org + same epoch fires callback.
    await act(async () => {
      dialogProps!.onCreated?.(payload);
      await flushMicrotasks();
    });
    expect(onTranscriptNoteCreated).toHaveBeenCalledTimes(1);
    expect(onTranscriptNoteCreated).toHaveBeenCalledWith(payload);

    // After cache epoch bump, stale callback must be ignored.
    bumpCacheEpoch(state.client);
    await act(async () => {
      dialogProps!.onCreated?.(payload);
      await flushMicrotasks();
    });
    expect(onTranscriptNoteCreated).toHaveBeenCalledTimes(1);
    expect(onOpenNote).not.toHaveBeenCalled();
  });

  it('surfaces role="alert" error and 44 px Retry controls on non-MODULE_OFF query failures and recovers on retry', async () => {
    let failMeetings = true;
    let failAgenda = true;
    state.meetingsListImpl = async () => {
      if (failMeetings) throw new Error('Meetings backend unavailable');
      return [makeMeeting({ id: MEETING_1_ID, title: 'Cuộc họp đã khôi phục' })];
    };
    state.agendaListImpl = async () => {
      if (failAgenda) throw new Error('Agenda backend unavailable');
      return { enabled: true, events: [makeEvent({ id: EVENT_1_ID, title: 'Lịch họp đã khôi phục' })] };
    };

    const { container } = await mountNode(
      'vi',
      <NotesMeetingsHub
        slug="org-a"
        writer={true}
        existingNotes={[]}
        onOpenNote={() => undefined}
      />,
    );

    await waitForCondition(
      () =>
        container.querySelector('[data-testid="notes-meetings-hub-unsaved-error"]') !== null &&
        container.querySelector('[data-testid="notes-meetings-hub-upcoming-error"]') !== null,
    );

    const unsavedErr = container.querySelector('[data-testid="notes-meetings-hub-unsaved-error"]');
    const upcomingErr = container.querySelector('[data-testid="notes-meetings-hub-upcoming-error"]');
    expect(unsavedErr).not.toBeNull();
    expect(upcomingErr).not.toBeNull();
    expect(unsavedErr!.querySelector('[role="alert"]')?.textContent).toContain('Meetings backend unavailable');
    expect(upcomingErr!.querySelector('[role="alert"]')?.textContent).toContain('Agenda backend unavailable');
    expect(container.querySelector('[data-testid="notes-meetings-hub-unsaved-empty"]')).toBeNull();
    expect(container.querySelector('[data-testid="notes-meetings-hub-upcoming-empty"]')).toBeNull();

    const unsavedRetry = container.querySelector('[data-testid="notes-meetings-hub-unsaved-retry"]');
    const upcomingRetry = container.querySelector('[data-testid="notes-meetings-hub-upcoming-retry"]');
    expect(unsavedRetry?.getAttribute('class')).toContain('max-md:min-h-11');
    expect(upcomingRetry?.getAttribute('class')).toContain('max-md:min-h-11');
    expect(unsavedRetry?.textContent).toBe(viMessages.common.retry);
    expect(upcomingRetry?.textContent).toBe(viMessages.common.retry);

    // Retry both strips and recover cleanly.
    failMeetings = false;
    failAgenda = false;
    await act(async () => {
      clickNode(unsavedRetry);
      clickNode(upcomingRetry);
    });
    await waitForCondition(
      () =>
        container.querySelector('[data-testid="notes-meetings-hub-unsaved-error"]') === null &&
        container.querySelector('[data-testid="notes-meetings-hub-upcoming-error"]') === null &&
        container.querySelector(`[data-testid="notes-hub-meeting-${MEETING_1_ID}"]`) !== null &&
        container.querySelector(`[data-testid="notes-hub-upcoming-${EVENT_1_ID}"]`) !== null,
    );

    expect(container.querySelector('[data-testid="notes-meetings-hub-unsaved-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="notes-meetings-hub-upcoming-error"]')).toBeNull();
    expect(container.querySelector(`[data-testid="notes-hub-meeting-${MEETING_1_ID}"]`)?.textContent).toContain(
      'Cuộc họp đã khôi phục',
    );
    expect(container.querySelector(`[data-testid="notes-hub-upcoming-${EVENT_1_ID}"]`)?.textContent).toContain(
      'Lịch họp đã khôi phục',
    );
  });

  it('still recognizes legacy prep notes whose titles retained ZWJ emoji sequences instead of creating duplicates', async () => {
    const zwjTitle = 'Họp kỹ thuật \u{1F468}\u200D\u{1F4BB}';
    const legacyPrepNote: NoteSummary = {
      id: NOTE_1_ID,
      title: `Chuẩn bị họp: ${zwjTitle}`,
      authorUserId: USER_1_ID,
      mine: true,
      notebookId: null,
      sourceMeetingId: null,
      sourceKind: null,
      visibility: 'private',
      tags: ['hop'],
      pinned: false,
      tainted: false,
      revision: 1,
      createdAt: '2026-12-09T01:00:00.000Z',
      updatedAt: '2026-12-09T01:00:00.000Z',
      archivedAt: null,
      deletedAt: null,
    };
    state.meetingsListImpl = async () => [];
    state.agendaListImpl = async () => ({
      enabled: true,
      events: [makeEvent({ id: EVENT_1_ID, title: zwjTitle })],
    });

    const onOpenNote = vi.fn();
    const { container } = await mountNode(
      'vi',
      <NotesMeetingsHub
        slug="org-a"
        writer={true}
        existingNotes={[legacyPrepNote]}
        onOpenNote={onOpenNote}
      />,
    );

    const prepBtn = container.querySelector(`[data-testid="notes-hub-prep-event-${EVENT_1_ID}"]`);
    expect(prepBtn?.textContent).toContain(viMessages.notes.meetingsHub.openPrepNote);

    await act(async () => {
      clickNode(prepBtn);
      await flushMicrotasks();
    });

    expect(state.notesCreateCalls).toHaveLength(0);
    expect(onOpenNote).toHaveBeenCalledWith(NOTE_1_ID, { visibility: 'private', notebookId: null });
  });

  it('hides strips quietly on MODULE_OFF and disables queries on org mismatch or blank slug', async () => {
    state.meetingsListImpl = async () => {
      throw Object.assign(new Error('Module off'), { code: 'MODULE_OFF' });
    };
    state.agendaListImpl = async () => {
      throw Object.assign(new Error('Module off'), { code: 'MODULE_OFF' });
    };

    const { container } = await mountNode(
      'en',
      <NotesMeetingsHub
        slug="org-a"
        writer={true}
        existingNotes={[]}
        onOpenNote={() => undefined}
      />,
    );

    expect(container.querySelector('[data-testid="notes-hub-transcript-import-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notes-meetings-hub-unsaved"]')).toBeNull();
    expect(container.querySelector('[data-testid="notes-meetings-hub-upcoming"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Blank slug renders null without firing queries.
    state.meetingsListCalls = 0;
    state.agendaListCalls = 0;
    expect(
      renderWithIntl(
        'vi',
        <NotesMeetingsHub
          slug="   "
          writer={true}
          existingNotes={[]}
          onOpenNote={() => undefined}
        />,
      ),
    ).toBe('');
    expect(state.meetingsListCalls).toBe(0);
    expect(state.agendaListCalls).toBe(0);

    // Org mismatch (slug="org-b" while liveOrgSlug="org-a") disables queries cleanly.
    await domHarness.teardownScopedDom();
    state.client.clear();
    state.liveOrgSlug = 'org-a';
    state.meetingsListImpl = async () => [makeMeeting({ id: MEETING_1_ID, title: 'Should not load' })];
    state.agendaListImpl = async () => ({ enabled: true, events: [makeEvent()] });
    state.meetingsListCalls = 0;
    state.agendaListCalls = 0;
    await mountNode(
      'vi',
      <NotesMeetingsHub
        slug="org-b"
        writer={true}
        existingNotes={[]}
        onOpenNote={() => undefined}
      />,
    );
    expect(state.meetingsListCalls).toBe(0);
    expect(state.agendaListCalls).toBe(0);
  });

  it('sanitizes BiDi/control/zero-width/lone-surrogate text, handles corrupt timestamps safely, meets 44 px mobile targets, and renders role="alert" mutation errors', async () => {
    state.fromMeetingSummaryImpl = async () => {
      throw new Error('Save failed');
    };
    state.notesCreateImpl = async () => {
      throw new Error('Prep failed');
    };
    state.meetingsListImpl = async () => [
      makeMeeting({
        id: MEETING_1_ID,
        title: `Ho\u0323p\u202e\u0000\u200b\ud83d Q4\u009b`,
        startedAt: 'not-a-timestamp',
        createdAt: '2026-02-30T10:00:00Z',
      }),
      makeMeeting({
        id: MEETING_2_ID,
        title: 'Họp có createdAt hợp lệ',
        startedAt: 'corrupt-date',
        createdAt: '2026-12-09T02:00:00.000Z',
      }),
    ];
    state.agendaListImpl = async () => ({
      enabled: true,
      events: [
        makeEvent({
          id: EVENT_1_ID,
          title: `Li\u0323ch\u2066\ufeff\udc00 ho\u0323p\u2069`,
          startsAt: '9999-99-99T99:99:99Z',
        }),
      ],
    });

    const notebooks: NotebookSummary[] = [
      makeNotebook({
        id: NB_ORG_ID,
        stackName: `Nho\u0301m\u202e\u200b A\u0007`,
        name: `So\u0302\u0309\u2066 chung\ud83d`,
      }),
      makeNotebook({
        id: NB_PRIVATE_ID,
        visibility: 'private',
        stackName: '   \u200b\u202e  ',
        name: 'Sổ riêng tư',
      }),
    ];

    const { container } = await mountNode(
      'vi',
      <NotesMeetingsHub
        slug="org-a"
        writer={true}
        existingNotes={[]}
        notebooks={notebooks}
        onOpenNote={() => undefined}
      />,
    );

    const meetingRow1 = container.querySelector(`[data-testid="notes-hub-meeting-${MEETING_1_ID}"]`)!;
    const meetingLink1 = meetingRow1.querySelector('a')!;
    expect(meetingLink1.getAttribute('class')).toContain('max-md:min-h-11');
    expect(meetingLink1.textContent).toBe('Họp Q4');
    expect(meetingRow1.textContent).not.toContain('not-a-timestamp');
    expect(meetingRow1.textContent).not.toContain('Invalid Date');

    // Corrupt startedAt falls back to valid createdAt.
    const meetingRow2 = container.querySelector(`[data-testid="notes-hub-meeting-${MEETING_2_ID}"]`)!;
    expect(meetingRow2.textContent).toContain('fmt-date:2026-12-09');

    // Event title sanitized and corrupt startsAt omitted cleanly.
    const eventRow = container.querySelector(`[data-testid="notes-hub-upcoming-${EVENT_1_ID}"]`)!;
    expect(eventRow.querySelector('p')?.textContent).toBe('Lịch họp');
    expect(eventRow.textContent).not.toContain('9999-99-99');

    // Notebook labels sanitized, and invisible stackName omitted without leading slash.
    const select = container.querySelector('[data-testid="notes-hub-default-notebook-select"]')!;
    expect(select.textContent).toContain('Nhóm A / Sổ chung');
    expect(select.textContent).toContain('Sổ riêng tư');
    expect(select.textContent).not.toContain('/ Sổ riêng tư');

    // Trigger both mutation errors and verify role="alert" containers.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="notes-hub-save-meeting-${MEETING_1_ID}"]`));
      clickNode(container.querySelector(`[data-testid="notes-hub-prep-event-${EVENT_1_ID}"]`));
      await flushMicrotasks();
    });

    const saveAlert = container.querySelector('[data-testid="notes-meetings-hub-save-error"]');
    const prepAlert = container.querySelector('[data-testid="notes-meetings-hub-prep-error"]');
    expect(saveAlert?.getAttribute('role')).toBe('alert');
    expect(saveAlert?.textContent).toContain('Save failed');
    expect(prepAlert?.getAttribute('role')).toBe('alert');
    expect(prepAlert?.textContent).toContain('Prep failed');

    // Verify zero coworker chat surfaces and preserved React.lazy on LazyNoteTranscriptDialog.
    expect(container.textContent).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
    const hubSrc = readFileSync(new URL('../src/components/notes-meetings-hub.tsx', import.meta.url), 'utf8');
    expect(hubSrc).not.toMatch(/^\s*import\s+(?!type\b).*from\s+['"]\.\/notes\/note-transcript-dialog\.tsx['"]/m);
    expect(hubSrc).toContain("import('./notes/note-transcript-dialog.tsx')");
    expect(hubSrc).toContain('<Suspense');
  });

  it('guards formatSafeHubTimestamp against throwing formatters, Invalid Date strings, and malformed ISO dates', () => {
    expect(formatSafeHubTimestamp('2026-12-09T02:00:00.000Z', (v) => `ok:${v}`)).toBe('ok:2026-12-09T02:00:00.000Z');
    expect(formatSafeHubTimestamp('2026-12-09', (v) => `ok:${v}`)).toBe('ok:2026-12-09');
    expect(formatSafeHubTimestamp('2026-02-30T00:00:00Z', (v) => v)).toBeNull();
    expect(formatSafeHubTimestamp('2026-12-09T25:00:00Z', (v) => v)).toBeNull();
    expect(formatSafeHubTimestamp('not-a-date', (v) => v)).toBeNull();
    expect(formatSafeHubTimestamp('', (v) => v)).toBeNull();
    expect(formatSafeHubTimestamp(null, (v) => v)).toBeNull();
    expect(
      formatSafeHubTimestamp('2026-12-09T02:00:00.000Z', () => {
        throw new RangeError('Invalid time value');
      }),
    ).toBeNull();
    expect(formatSafeHubTimestamp('2026-12-09T02:00:00.000Z', () => 'Invalid Date')).toBeNull();

    expect(sanitizeHubDisplayText(`Ho\u0323p\u202e\u2066\u200b\u0000\ud83d  mới\u2069`)).toBe('Họp mới');
    expect(sanitizeOpenItemText(`Kê\u0301\u202e toa\u0301n\u200d\ufeff\udc00`)).toBe('Kế toán');
  });

  it('hardens OpenItemLine: unknown taskStatus safety, assigneeSeat fallback, blank who omission, sanitization, and single briefItemDue call', () => {
    // 1. Supported statuses render translated badges in vi and en without errors.
    for (const status of ['todo', 'in_progress', 'waiting', 'in_review'] as const) {
      const htmlVi = renderWithIntl(
        'vi',
        <ul>
          <OpenItemLine n={1} item={makeOpenItem({ taskStatus: status })} testId="open-item" />
        </ul>,
      );
      expect(htmlVi).toContain(viMessages.meetings.series.status[status]);

      const htmlEn = renderWithIntl(
        'en',
        <ul>
          <OpenItemLine n={1} item={makeOpenItem({ taskStatus: status })} testId="open-item" />
        </ul>,
      );
      expect(htmlEn).toContain(en.meetings.series.status[status]);
    }

    // 2. Unknown runtime taskStatus never throws MISSING_MESSAGE and renders no status badge.
    for (const badStatus of ['done', 'cancelled', '__proto__', 'unknown_future_status', '']) {
      state.briefItemDueCalls = 0;
      const html = renderWithIntl(
        'vi',
        <ul>
          <OpenItemLine
            n={2}
            item={makeOpenItem({ taskStatus: badStatus as unknown as SeriesOpenItem['taskStatus'] })}
            testId="open-item-unknown-status"
          />
        </ul>,
      );
      expect(html).toContain('data-testid="open-item-unknown-status"');
      expect(html).toContain('Gửi báo giá khách hàng');
      expect(html).not.toContain('meetings.series.status');
      expect(state.briefItemDueCalls).toBe(1);
    }

    // 3. Blank/invisible assigneeSeat falls back to sanitized item.who; title/who sanitized & NFC normalized.
    state.briefItemDueCalls = 0;
    const fallbackHtml = renderWithIntl(
      'vi',
      <ul>
        <OpenItemLine
          n={3}
          item={makeOpenItem({
            title: `Gu\u031b\u0309i\u202e ba\u0301o\u0007 gia\u0301\ud83d`,
            assigneeSeat: '   \u200b\u202e\ufeff   ',
            who: `Lan\u2066\u200c Anh\u2069`,
            whoUserId: null,
          })}
          testId="open-item-fallback"
        />
      </ul>,
    );
    expect(fallbackHtml).toContain('Gửi báo giá');
    expect(fallbackHtml).toContain('Lan Anh');
    expect(fallbackHtml).not.toContain('\u202e');
    expect(fallbackHtml).not.toContain('\u200b');
    expect(state.briefItemDueCalls).toBe(1);

    // 4. When both assigneeSeat and who are blank/invisible, the who span is omitted completely.
    const noWhoHtml = renderWithIntl(
      'vi',
      <ul>
        <OpenItemLine
          n={4}
          item={makeOpenItem({
            assigneeSeat: '\u200b\u202e',
            who: '   \ufeff\u00ad   ',
            whoUserId: null,
            assigned: false,
            taskStatus: null,
            whenDate: null,
            due: null,
          })}
          testId="open-item-no-who"
        />
      </ul>,
    );
    expect(noWhoHtml).toContain(viMessages.meetings.series.unassigned);
    expect(noWhoHtml).not.toContain('class="text-muted-foreground"');

    // 5. Corrupt item.due never throws RangeError from briefItemDue.
    state.briefItemDueCalls = 0;
    const corruptDueHtml = renderWithIntl(
      'vi',
      <ul>
        <OpenItemLine
          n={5}
          item={makeOpenItem({
            due: 'not-a-valid-iso-date',
            whenDate: null,
          })}
          testId="open-item-corrupt-due"
        />
      </ul>,
    );
    expect(corruptDueHtml).toContain('data-testid="open-item-corrupt-due"');
    expect(corruptDueHtml).not.toContain('Invalid Date');
    expect(state.briefItemDueCalls).toBe(1);
  });
});
