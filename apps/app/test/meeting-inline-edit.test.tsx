// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Web inline action-item editing and manual meeting title rename (#9460):
// non-viewer recorder permissions, stage/status gating, basedOn optimistic concurrency,
// stale-conflict preservation and reload, AI-off manual rename, keyboard Enter/Escape,
// focus management, query invalidation, and vi/en copy parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MEETING_TITLE_MAX, type ActionItemView, type MeetingDetail, type MeetingResults as Results } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000010';
const MEETING_ID_2 = '00000000-0000-4000-8000-000000000020';
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const READER_LAN = '22222222-2222-4222-8222-222222222222';
const READER_NAM = '33333333-3333-4333-8333-333333333333';
const ITEM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  meetingId: '00000000-0000-4000-8000-000000000010',
  editCalls: [] as Array<Record<string, unknown>>,
  editHandler: null as null | ((input: Record<string, unknown>) => Promise<{ itemId: string }>),
  acceptCalls: [] as Array<Record<string, unknown>>,
  acceptHandler: null as null | ((input: Record<string, unknown>) => Promise<{ taskId: string }>),
  acceptCleanCalls: [] as Array<Record<string, unknown>>,
  acceptCleanHandler: null as null | ((input: Record<string, unknown>) => Promise<{ accepted: number }>),
  publishCalls: [] as Array<Record<string, unknown>>,
  publishHandler: null as null | ((input: Record<string, unknown>) => Promise<Record<string, unknown>>),
  assigneeSuggestHandler: null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  resultsGetHandler: null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  redactCandidatesHandler: null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  renameCalls: [] as Array<Record<string, unknown>>,
  renameHandler: null as null | ((input: Record<string, unknown>) => Promise<{ meetingId: string; title: string }>),
  invalidatedKeys: [] as unknown[],
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:3000',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const origInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    if (filters?.queryKey !== undefined) state.invalidatedKeys.push(filters.queryKey);
    return origInvalidate(filters as Parameters<QueryClient['invalidateQueries']>[0]);
  }) as QueryClient['invalidateQueries'];
  state.client = qc;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
              queryFn: () => {
                if (route === 'meetings.results.get' && state.resultsGetHandler) {
                  return state.resultsGetHandler(opts?.input ?? {});
                }
                if (route === 'meetings.transcript.redactCandidates' && state.redactCandidatesHandler) {
                  return state.redactCandidatesHandler(opts?.input ?? {});
                }
                return new Promise(() => undefined);
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.actionItems.edit') {
              const payload = input ?? {};
              state.editCalls.push(payload);
              if (state.editHandler) return state.editHandler(payload);
              return { itemId: String(payload.itemId ?? ITEM_ID) };
            }
            if (route === 'meetings.actionItems.accept') {
              const payload = input ?? {};
              state.acceptCalls.push(payload);
              if (state.acceptHandler) return state.acceptHandler(payload);
              return { taskId: 'task-1' };
            }
            if (route === 'meetings.actionItems.acceptClean') {
              const payload = input ?? {};
              state.acceptCleanCalls.push(payload);
              if (state.acceptCleanHandler) return state.acceptCleanHandler(payload);
              return { accepted: 1 };
            }
            if (route === 'meetings.results.publish') {
              const payload = input ?? {};
              state.publishCalls.push(payload);
              if (state.publishHandler) return state.publishHandler(payload);
              return { published: true };
            }
            if (route === 'meetings.assignee.suggest') {
              const payload = input ?? {};
              if (state.assigneeSuggestHandler) return state.assigneeSuggestHandler(payload);
              return { state: 'none', suggestion: null, errorCode: null };
            }
            if (route === 'meetings.rename') {
              const payload = input ?? {};
              state.renameCalls.push(payload);
              if (state.renameHandler) return state.renameHandler(payload);
              return { meetingId: String(payload.meetingId ?? MEETING_ID), title: String(payload.title ?? '') };
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: qc,
    errorMessage: (e: unknown) => {
      if (e instanceof Error) return e.message;
      if (e && typeof e === 'object' && 'message' in e && typeof (e as { message?: unknown }).message === 'string') {
        return (e as { message: string }).message;
      }
      return String(e);
    },
    apiFetch: vi.fn(async () => ({ blob: async () => new Blob([]) })),
    fetchVideoTicket: vi.fn(async () => ({ ticket: 't1', expiresInSeconds: 60 })),
    isStepUpRequired: () => false,
    getCurrentOrg: () => 'acme',
    setCurrentOrg: vi.fn(),
    assembleLivePieces: vi.fn(),
    claimImportedMedia: vi.fn(async () => undefined),
    claimImportedTranscript: vi.fn(async () => undefined),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'meetings'], aiEnabled: false }) }));

vi.mock('../src/i18n/provider.tsx', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLocaleSetting: () => ({ locale: 'en' as const, setLocale: () => undefined }),
  useFormat: () => ({
    date: (v: string | null | undefined) => (v ? `d:${v.slice(0, 10)}` : ''),
    dateTime: (v: string | null | undefined) => (v ? `dt:${v.slice(0, 16)}` : ''),
    time: (v: string | null | undefined) => (v ? `t:${v.slice(11, 16)}` : ''),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    decimal: (v: string) => v,
    aiAmount: (v: string) => `$${v}`,
    money: (amount: string | null | undefined, currency = 'VND') => `${amount ?? ''} ${currency}`,
    fileSize: (bytes: number) => `${bytes} B`,
    monthYear: (v: string) => v.slice(0, 7),
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme', id: state.meetingId }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingResults,
  attendeeOptionIds,
  buildActionItemEditPayload,
  canEditActionItem,
  isActionItemConflictError,
  isMeetingResultsAccessRevokedError,
} = await import('../src/components/meeting-results.tsx');
const { MeetingDetailPage, MeetingTitleRename, canRenameMeeting } = await import('../src/routes/meeting-detail.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function keyDownNode(node: FakeDomNode, key: string, isComposing = false): void {
  node.dispatchEvent({ type: 'keydown', key, isComposing, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

const makeItem = (over: Partial<ActionItemView> = {}): ActionItemView => ({
  id: ITEM_ID,
  updatedAt: '2026-12-16T08:00:00.000Z',
  stage: 'draft',
  status: 'suggested',
  title: 'Gửi báo giá cho khách A',
  who: 'Lan',
  whoUserId: READER_LAN,
  when: 'Thứ sáu',
  whenDate: '2026-12-18',
  transcriptSeconds: 95,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: false,
  suggestion: null,
  ...over,
});

const makeMeetingDetail = (over: Partial<MeetingDetail> = {}): MeetingDetail => ({
  id: MEETING_ID,
  title: 'Họp giao ban tuần',
  language: 'vi',
  visibility: 'attendees',
  status: 'ready',
  recorderUserId: RECORDER_ID,
  startedAt: '2026-12-16T02:00:00.000Z',
  endedAt: '2026-12-16T02:30:00.000Z',
  lengthSeconds: 1800,
  keepVideo: false,
  liveNotes: false,
  summaryTemplate: 'general',
  place: null,
  audioRetentionDate: '2027-01-16',
  textRetentionDate: null,
  hasAudio: false,
  hasVideo: false,
  hasTranscript: false,
  platform: null,
  readersCount: 2,
  createdAt: '2026-12-16T02:00:00.000Z',
  updatedAt: '2026-12-16T02:30:00.000Z',
  consentMethod: 'told_at_start',
  consentConfirmedBy: RECORDER_ID,
  consentConfirmedAt: '2026-12-16T01:59:00.000Z',
  consentNoticeVersion: 'v1',
  recordingStopReason: null,
  platformTranscriptCut: false,
  readers: [READER_LAN, READER_NAM],
  videoRetentionDate: null,
  isRecorder: true,
  minutesTemplate: null,
  ...over,
});

function seedResultsQueries(items: ActionItemView[], role: 'owner' | 'admin' | 'member' | 'viewer' | undefined = 'member', isRecorder = true): void {
  state.client.setQueryData(['me', 'get'], { userId: RECORDER_ID });
  if (role !== undefined) {
    state.client.setQueryData(['org', 'get'], {
      role,
      name: 'Acme',
      members: [
        { userId: RECORDER_ID, displayName: 'Chủ tọa', email: 'rec@example.com', role: 'member' },
        { userId: READER_LAN, displayName: 'Chị Lan', email: 'lan@example.com', role: 'member' },
        { userId: READER_NAM, displayName: 'Anh Nam', email: 'nam@example.com', role: 'member' },
      ],
    });
  }
  state.client.setQueryData(['chart', 'get'], { positions: [] });
  state.client.setQueryData(['meetings', 'results', 'summaryStatus', { meetingId: MEETING_ID }], { meetingId: MEETING_ID, enabled: false });
  state.client.setQueryData(['meetings', 'results', 'get', { meetingId: MEETING_ID }], {
    meetingId: MEETING_ID,
    isRecorder,
    draft: null,
    published: isRecorder ? null : { id: 'r-pub', feature: 'manual', stage: 'published', summary: 'Tóm tắt', decisions: [], tainted: false },
    items,
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  } satisfies Results);
}

function seedDetailPageQueries(meeting: MeetingDetail, role: 'owner' | 'admin' | 'member' | 'viewer' = 'member'): void {
  state.meetingId = meeting.id;
  state.client.setQueryData(['me', 'get'], { userId: RECORDER_ID });
  state.client.setQueryData(['org', 'get'], {
    role,
    name: 'Acme',
    members: [
      { userId: RECORDER_ID, displayName: 'Chủ tọa', email: 'rec@example.com', role },
      { userId: READER_LAN, displayName: 'Chị Lan', email: 'lan@example.com', role: 'member' },
    ],
  });
  state.client.setQueryData(['meetings', 'get', { meetingId: meeting.id }], meeting);
  state.client.setQueryData(['meetings', 'transcript', 'get', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    stage: 'none',
    segments: [],
  });
  state.client.setQueryData(['meetings', 'results', 'get', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    draft: null,
    published: null,
    items: [],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  });
  state.client.setQueryData(['meetings', 'results', 'chaptersGet', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    draft: [],
    published: [],
  });
  state.client.setQueryData(['meetings', 'links', 'list', { meetingId: meeting.id }], []);
  state.client.setQueryData(['meetings', 'title', 'status', { meetingId: meeting.id }], { meetingId: meeting.id, enabled: false, reason: 'off' });
}

describe('inline action-item edit and manual rename helpers (issue 9460)', () => {
  it('enforces exact role, recorder, stage, and status rules for inline action-item edit', () => {
    expect(canEditActionItem({ isRecorder: true, orgRole: 'member', stage: 'draft', status: 'suggested' })).toBe(true);
    expect(canEditActionItem({ isRecorder: true, orgRole: 'admin', stage: 'draft', status: 'suggested' })).toBe(true);
    expect(canEditActionItem({ isRecorder: true, orgRole: 'owner', stage: 'draft', status: 'suggested' })).toBe(true);
    expect(canEditActionItem({ isRecorder: true, orgRole: 'viewer', stage: 'draft', status: 'suggested' })).toBe(false);
    expect(canEditActionItem({ isRecorder: true, orgRole: undefined, stage: 'draft', status: 'suggested' })).toBe(false);
    expect(canEditActionItem({ isRecorder: false, orgRole: 'owner', stage: 'draft', status: 'suggested' })).toBe(false);
    expect(canEditActionItem({ isRecorder: true, orgRole: 'member', stage: 'published', status: 'suggested' })).toBe(false);
    expect(canEditActionItem({ isRecorder: true, orgRole: 'member', stage: 'draft', status: 'accepted' })).toBe(false);
    expect(canEditActionItem({ isRecorder: true, orgRole: 'member', stage: 'draft', status: 'dismissed' })).toBe(false);
  });

  it('recognizes stale/conflict errors and deduplicates attendee picker options', () => {
    expect(isActionItemConflictError({ code: 'DRAFT_STALE', status: 409 })).toBe(true);
    expect(isActionItemConflictError({ code: 'CONFLICT' })).toBe(true);
    expect(isActionItemConflictError({ data: { code: 'STALE' } })).toBe(true);
    expect(isActionItemConflictError({ status: 409 })).toBe(true);
    expect(isActionItemConflictError({ code: 'ACTION_ITEM_ACCEPTED' })).toBe(true);
    expect(isActionItemConflictError(new Error('DRAFT_STALE'))).toBe(true);
    expect(isActionItemConflictError({ code: 'VALIDATION', status: 422 })).toBe(false);
    expect(isActionItemConflictError(null)).toBe(false);

    expect(attendeeOptionIds([READER_LAN, READER_NAM, READER_LAN], RECORDER_ID, READER_LAN)).toEqual([
      RECORDER_ID,
      READER_LAN,
      READER_NAM,
    ]);
  });

  it('gates manual meeting rename to non-viewer recorders', () => {
    expect(canRenameMeeting(true, 'member')).toBe(true);
    expect(canRenameMeeting(true, 'admin')).toBe(true);
    expect(canRenameMeeting(true, 'owner')).toBe(true);
    expect(canRenameMeeting(true, 'viewer')).toBe(false);
    expect(canRenameMeeting(true, undefined)).toBe(false);
    expect(canRenameMeeting(false, 'owner')).toBe(false);
  });

  it('builds partial action-item edit payloads and omits unchanged whoUserId', () => {
    const baseline = {
      title: 'Gửi báo giá',
      who: 'Lan',
      whoUserId: READER_LAN,
      when: 'Thứ sáu',
      whenDate: '2026-12-18',
      basedOn: '2026-12-16T08:00:00.000Z',
    };
    expect(
      buildActionItemEditPayload({
        itemId: ITEM_ID,
        baseline,
        draft: { title: '  Gửi báo giá  ', who: ' Lan ', whoUserId: READER_LAN, when: 'Thứ sáu', whenDate: '2026-12-18' },
      }),
    ).toBeNull();

    const titleOnly = buildActionItemEditPayload({
      itemId: ITEM_ID,
      baseline,
      draft: { title: '  Gửi báo giá mới  ', who: 'Lan', whoUserId: READER_LAN, when: 'Thứ sáu', whenDate: '2026-12-18' },
    });
    expect(titleOnly).toEqual({
      itemId: ITEM_ID,
      title: 'Gửi báo giá mới',
      basedOn: '2026-12-16T08:00:00.000Z',
    });
    expect(titleOnly).not.toHaveProperty('whoUserId');

    expect(
      buildActionItemEditPayload({
        itemId: ITEM_ID,
        baseline,
        draft: { title: 'Gửi báo giá', who: ' ', whoUserId: '', when: '', whenDate: '' },
      }),
    ).toEqual({
      itemId: ITEM_ID,
      who: '',
      whoUserId: null,
      when: '',
      whenDate: null,
      basedOn: '2026-12-16T08:00:00.000Z',
    });
  });
});

function createMeetingDomHarness(getPathname: () => string) {
  let savedLocation: { had: boolean; value: unknown } | null = null;
  const domHarness = createScopedDomHarness(() => {
    if (savedLocation) {
      if (savedLocation.had) (globalThis as Record<string, unknown>).location = savedLocation.value;
      else delete (globalThis as Record<string, unknown>).location;
      savedLocation = null;
    }
  });
  return {
    domHarness,
    install: () => {
      const body = domHarness.installScopedDom();
      if (!savedLocation) {
        savedLocation = {
          had: 'location' in globalThis,
          value: (globalThis as Record<string, unknown>).location,
        };
      }
      (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
        pathname: getPathname(),
        search: '',
        hash: '',
      };
      return body;
    },
  };
}

describe('MeetingResults inline action-item edit (issue 9460)', () => {
  const { domHarness, install } = createMeetingDomHarness(() => `/acme/meetings/${MEETING_ID}`);

  beforeEach(() => {
    state.client.clear();
    state.editCalls = [];
    state.editHandler = null;
    state.acceptCalls = [];
    state.acceptHandler = null;
    state.acceptCleanCalls = [];
    state.acceptCleanHandler = null;
    state.publishCalls = [];
    state.publishHandler = null;
    state.assigneeSuggestHandler = null;
    state.resultsGetHandler = null;
    state.redactCandidatesHandler = null;
    state.renameCalls = [];
    state.renameHandler = null;
    state.invalidatedKeys = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function mountResults(locale: 'en' | 'vi' = 'en') {
    const body = install();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderTree = () => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <MeetingResults meetingId={MEETING_ID} readers={[READER_LAN, READER_NAM]} />
        </IntlProvider>
      </QueryClientProvider>
    );
    return {
      container,
      render: async () => {
        await act(async () => {
          root.render(renderTree());
        });
      },
    };
  }

  it('hides Edit for viewers, non-recorders, published, accepted, and dismissed items', async () => {
    seedResultsQueries([makeItem({ stage: 'draft', status: 'suggested' })], 'viewer', true);
    const view = mountResults('en');
    await view.render();
    expect(view.container.querySelector('[data-testid="action-item-edit-button"]')).toBeNull();

    seedResultsQueries([makeItem({ stage: 'published', status: 'suggested' })], 'member', false);
    await view.render();
    expect(view.container.querySelector('[data-testid="action-item-edit-button"]')).toBeNull();

    seedResultsQueries(
      [
        makeItem({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', stage: 'published', status: 'suggested' }),
        makeItem({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', stage: 'draft', status: 'accepted', taskId: 't1' }),
        makeItem({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', stage: 'draft', status: 'dismissed' }),
      ],
      'member',
      true,
    );
    await view.render();
    expect(view.container.querySelector('[data-testid="action-item-edit-button"]')).toBeNull();
  });

  it('edits title, who/whoUserId, when/whenDate with basedOn, invalidates queries, and restores focus', async () => {
    seedResultsQueries([makeItem()], 'member', true);
    const view = mountResults('en');
    await view.render();

    const trigger = view.container.querySelector('[data-testid="action-item-edit-button"]')!;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute('aria-label')).toBe('Edit: Gửi báo giá cho khách A');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      clickNode(trigger);
    });

    const titleInput = view.container.querySelector('[data-testid="action-item-edit-title"]')!;
    const whoInput = view.container.querySelector('[data-testid="action-item-edit-who"]')!;
    const attendeeSelect = view.container.querySelector('[data-testid="action-item-edit-attendee"]')!;
    const whenInput = view.container.querySelector('[data-testid="action-item-edit-when"]')!;
    const dateInput = view.container.querySelector('[data-testid="action-item-edit-date"]')!;

    expect(titleInput.value).toBe('Gửi báo giá cho khách A');
    expect(whoInput.value).toBe('Lan');
    expect(attendeeSelect.value).toBe(READER_LAN);
    expect(whenInput.value).toBe('Thứ sáu');
    expect(dateInput.value).toBe('18/12/2026');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(titleInput);

    await act(async () => {
      setInputValue(titleInput, '  Gửi hợp đồng bản cuối  ');
      setInputValue(whoInput, '  Anh Nam  ');
      setSelectValue(attendeeSelect, READER_NAM);
      setInputValue(whenInput, '  Thứ hai tuần sau  ');
      setInputValue(dateInput, '21/12/2026');
    });

    const form = view.container.querySelector('[data-testid="action-item-edit-form"]')!;
    await act(async () => {
      submitForm(form);
    });
    await flushAsync();

    expect(state.editCalls).toEqual([
      {
        itemId: ITEM_ID,
        title: 'Gửi hợp đồng bản cuối',
        who: 'Anh Nam',
        whoUserId: READER_NAM,
        when: 'Thứ hai tuần sau',
        whenDate: '2026-12-21',
        basedOn: '2026-12-16T08:00:00.000Z',
      },
    ]);

    const keyStrings = state.invalidatedKeys.map((k) => JSON.stringify(k));
    expect(keyStrings).toContain(`["meetings","results","get",{"meetingId":"${MEETING_ID}"}]`);
    expect(keyStrings).toContain(`["meetings","transcript","redactCandidates",{"meetingId":"${MEETING_ID}"}]`);
    expect(keyStrings).toContain('["meetings","actionItems","openList"]');
    expect(keyStrings).toContain(`["meetings","translation","get",{"meetingId":"${MEETING_ID}"}]`);
    expect(keyStrings).not.toContain('["meetings","results"]');
    expect(keyStrings).not.toContain('["meetings","get"]');

    expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).toBeNull();
    const reopenedTrigger = view.container.querySelector('[data-testid="action-item-edit-button"]');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(reopenedTrigger);
  });

  it('omits unchanged whoUserId when a previously assigned attendee is no longer a meeting reader and supports clearing nullable fields', async () => {
    const REMOVED_ATTENDEE = '44444444-4444-4444-8444-444444444444';
    seedResultsQueries([makeItem({ whoUserId: REMOVED_ATTENDEE })], 'member', true);
    const view = mountResults('en');
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });
    expect(view.container.querySelector('[data-testid="action-item-edit-attendee"]')?.value).toBe(REMOVED_ATTENDEE);

    // Editing title only omits unchanged whoUserId so removed attendees do not fail checkAttendee.
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-title"]')!, 'Chỉ sửa tiêu đề');
    });
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    await flushAsync();

    expect(state.editCalls).toEqual([
      {
        itemId: ITEM_ID,
        title: 'Chỉ sửa tiêu đề',
        basedOn: '2026-12-16T08:00:00.000Z',
      },
    ]);
    expect(state.editCalls[0]).not.toHaveProperty('whoUserId');

    // Re-opening without edits closes cleanly with zero RPC calls; clearing nullable fields sends explicit empty/null patches only.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    expect(state.editCalls).toHaveLength(1);
    expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).toBeNull();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-who"]')!, '  ');
      setSelectValue(view.container.querySelector('[data-testid="action-item-edit-attendee"]')!, '');
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-when"]')!, '');
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-date"]')!, '');
    });

    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    await flushAsync();

    expect(state.editCalls[1]).toEqual({
      itemId: ITEM_ID,
      who: '',
      whoUserId: null,
      when: '',
      whenDate: null,
      basedOn: '2026-12-16T08:00:00.000Z',
    });
  });

  it('supports Enter-to-save, Escape-to-cancel, IME composition guard, aria-invalid wiring, pending state, and error refocus', async () => {
    let resolveEdit: ((v: { itemId: string }) => void) | null = null;
    state.editHandler = () =>
      new Promise((resolve) => {
        resolveEdit = resolve;
      });
    seedResultsQueries([makeItem()], 'member', true);
    const view = mountResults('en');
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });

    const titleInput = view.container.querySelector('[data-testid="action-item-edit-title"]')!;
    await act(async () => {
      setInputValue(titleInput, '   ');
    });
    expect(view.container.querySelector('[data-testid="action-item-edit-save"]')?.disabled).toBe(true);
    await act(async () => {
      keyDownNode(titleInput, 'Enter');
    });
    expect(state.editCalls).toHaveLength(0);
    expect(view.container.textContent).toContain(en.meetings.results.editTitleEmpty);
    expect(titleInput.getAttribute('aria-invalid')).toBe('true');
    const describedId = titleInput.getAttribute('aria-describedby');
    expect(describedId).toBeTruthy();
    expect(view.container.querySelector(`[id="${describedId}"]`)?.textContent).toContain(en.meetings.results.editTitleEmpty);

    // IME composition ignores Enter and Escape until composition completes.
    await act(async () => {
      setInputValue(titleInput, 'Đang gõ tiếng Việt');
      keyDownNode(titleInput, 'Enter', true);
      keyDownNode(view.container.querySelector('[data-testid="action-item-edit-form"]')!, 'Escape', true);
    });
    expect(state.editCalls).toHaveLength(0);
    expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).not.toBeNull();

    await act(async () => {
      keyDownNode(view.container.querySelector('[data-testid="action-item-edit-form"]')!, 'Escape');
    });
    expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).toBeNull();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(
      view.container.querySelector('[data-testid="action-item-edit-button"]'),
    );

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });
    const reopenedInput = view.container.querySelector('[data-testid="action-item-edit-title"]')!;
    await act(async () => {
      setInputValue(reopenedInput, 'Chốt đơn hàng');
    });
    await act(async () => {
      keyDownNode(reopenedInput, 'Enter');
    });
    expect(state.editCalls).toHaveLength(1);
    expect(view.container.querySelector('[data-testid="action-item-edit-save"]')?.disabled).toBe(true);
    expect(view.container.querySelector('[data-testid="action-item-edit-cancel"]')?.disabled).toBe(true);

    await act(async () => {
      resolveEdit?.({ itemId: ITEM_ID });
    });
    await flushAsync();
    expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).toBeNull();

    // Non-conflict failure restores focus to the title input once pending ends.
    state.editHandler = async () => {
      throw Object.assign(new Error('Validation failed'), { code: 'VALIDATION', status: 422 });
    };
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-title"]')!, 'Sửa gây lỗi server');
    });
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    await flushAsync();
    expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).not.toBeNull();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(
      view.container.querySelector('[data-testid="action-item-edit-title"]'),
    );
  });

  it('handles DRAFT_STALE / CONFLICT by showing reload notice, invalidating queries, preserving user input, and allowing reload + retry', async () => {
    seedResultsQueries([makeItem({ updatedAt: '2026-12-16T08:00:00.000Z' })], 'member', true);
    state.editHandler = async () => {
      throw Object.assign(new Error('This draft changed since you opened it'), { code: 'DRAFT_STALE', status: 409 });
    };
    const view = mountResults('en');
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });

    const titleInput = view.container.querySelector('[data-testid="action-item-edit-title"]')!;
    await act(async () => {
      setInputValue(titleInput, 'Sửa của tôi chưa kịp lưu');
    });
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    await flushAsync();

    // User input stays intact inside the open form while conflict notice & reload button show.
    expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="action-item-edit-title"]')?.value).toBe('Sửa của tôi chưa kịp lưu');
    expect(view.container.textContent).toContain(en.meetings.results.editConflict);
    expect(view.container.querySelector('[data-testid="action-item-edit-reload"]')).not.toBeNull();
    expect(state.invalidatedKeys.map((k) => JSON.stringify(k))).toContain(`["meetings","results","get",{"meetingId":"${MEETING_ID}"}]`);
    expect(state.invalidatedKeys.map((k) => JSON.stringify(k))).toContain('["meetings","actionItems","openList"]');

    // Simulate server refetch bringing newer row version & redacted title; user input is STILL preserved until user clicks Reload latest.
    await act(async () => {
      seedResultsQueries(
        [makeItem({ title: 'Gửi báo giá cho [đã ẩn]', updatedAt: '2026-12-16T08:05:00.000Z' })],
        'member',
        true,
      );
    });
    await flushAsync();
    expect(view.container.querySelector('[data-testid="action-item-edit-title"]')?.value).toBe('Sửa của tôi chưa kịp lưu');

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-reload"]')!);
    });
    expect(view.container.querySelector('[data-testid="action-item-edit-title"]')?.value).toBe('Gửi báo giá cho [đã ẩn]');
    expect(view.container.querySelector('[data-testid="action-item-edit-reload"]')).toBeNull();

    state.editHandler = null;
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-title"]')!, 'Gửi báo giá bản đã che');
    });
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    await flushAsync();

    expect(state.editCalls.at(-1)).toMatchObject({
      itemId: ITEM_ID,
      title: 'Gửi báo giá bản đã che',
      basedOn: '2026-12-16T08:05:00.000Z',
    });
  });

  it('shows locked notice and restores focus to row when item transitions to published during edit', async () => {
    seedResultsQueries([makeItem({ stage: 'draft', status: 'suggested' })], 'member', true);
    state.editHandler = async () => {
      throw Object.assign(new Error('Action item not found'), { code: 'ACTION_ITEM_NOT_FOUND', status: 404 });
    };
    const view = mountResults('en');
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-title"]')!, 'Bản nháp chưa kịp lưu');
    });
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    await flushAsync();

    // Server refetch reports item was published while editing: preserve unsaved text, show locked notice, hide Reload, disable Save.
    await act(async () => {
      seedResultsQueries([makeItem({ stage: 'published', status: 'suggested' })], 'member', true);
    });
    await flushAsync();

    expect(view.container.querySelector('[data-testid="action-item-edit-title"]')?.value).toBe('Bản nháp chưa kịp lưu');
    expect(view.container.textContent).toContain(en.meetings.results.editLocked);
    expect(view.container.querySelector('[data-testid="action-item-edit-reload"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="action-item-edit-save"]')?.disabled).toBe(true);

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-cancel"]')!);
    });
    expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).toBeNull();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(
      view.container.querySelector('[data-testid="action-item"]'),
    );
  });

  it('recomputes seat and clears stale Vy suggestion when inline who text changes while whoUserId stays null (issue 9485)', async () => {
    const SEAT_LAN = 'seat-lan';
    const SEAT_NAM = 'seat-nam';
    const SEAT_NAM_ALT = 'seat-nam-alt';
    const seatSuggestionLan = {
      userId: READER_LAN,
      name: 'Chị Lan',
      source: 'attendee' as const,
      positions: [{ id: SEAT_LAN, title: 'Kế toán' }],
    };
    const seatSuggestionNam = {
      userId: READER_NAM,
      name: 'Anh Nam',
      source: 'attendee' as const,
      positions: [{ id: SEAT_NAM, title: 'Bán hàng' }],
    };

    const seedWithSeats = (items: ActionItemView[]) => {
      seedResultsQueries(items, 'member', true);
      state.client.setQueryData(['chart', 'get'], {
        positions: [
          { id: SEAT_LAN, title: 'Kế toán', status: 'active' },
          { id: SEAT_NAM, title: 'Bán hàng', status: 'active' },
          { id: SEAT_NAM_ALT, title: 'Hỗ trợ', status: 'active' },
        ],
      });
      state.client.setQueryData(['meetings', 'assignee', 'status'], { enabled: true, reason: null, estimate: null });
    };

    seedWithSeats([makeItem({ who: 'Lan', whoUserId: null, positions: [], suggestion: seatSuggestionLan })]);
    const view = mountResults('en');
    await view.render();

    const seatSelect = () => view.container.querySelector(`select[aria-label="${en.meetings.results.seat}"]`)!;
    expect(seatSelect().value).toBe(SEAT_LAN);

    // Edit who text from 'Lan' to 'Nam' with whoUserId still null; does not invalidate translation.get since title is unchanged.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-who"]')!, 'Nam');
    });
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    await flushAsync();

    expect(state.editCalls).toEqual([
      {
        itemId: ITEM_ID,
        who: 'Nam',
        basedOn: '2026-12-16T08:00:00.000Z',
      },
    ]);
    expect(state.invalidatedKeys.map((k) => JSON.stringify(k))).not.toContain(
      `["meetings","translation","get",{"meetingId":"${MEETING_ID}"}]`,
    );

    // Server refetch returns recomputed suggestion for Nam while whoUserId remains null.
    await act(async () => {
      seedWithSeats([makeItem({ who: 'Nam', whoUserId: null, positions: [], suggestion: seatSuggestionNam })]);
    });
    await flushAsync();

    expect(seatSelect().value).toBe(SEAT_NAM);
    const makeTaskBtn = view.container.querySelectorAll('button').find((b) => b.textContent === en.meetings.results.makeTask)!;
    await act(async () => {
      clickNode(makeTaskBtn);
    });
    await flushAsync();
    expect(state.acceptCalls.at(-1)?.positionId).toBe(SEAT_NAM);

    // Now simulate an unmatched name where user asks Vy, then edits who text to a different unmatched name.
    state.assigneeSuggestHandler = async () => ({
      state: 'suggested',
      suggestion: { userId: READER_LAN, name: 'Chị Lan', positions: [{ id: SEAT_LAN, title: 'Kế toán' }] },
      errorCode: null,
    });
    await act(async () => {
      seedWithSeats([makeItem({ who: 'Người lạ 1', whoUserId: null, positions: [], suggestion: null })]);
    });
    await flushAsync();
    expect(seatSelect().value).toBe('');

    const askVyBtn = view.container.querySelector('[data-testid="assignee-ask-button"]')!;
    await act(async () => {
      clickNode(askVyBtn);
    });
    await flushAsync();
    expect(view.container.querySelector('[data-testid="assignee-suggestion"]')?.textContent).toContain('Chị Lan');
    expect(seatSelect().value).toBe(SEAT_LAN);

    // Inline edit who text to another unmatched name: Vy suggestion and seat selection must reset immediately upon save, even before refetch.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-who"]')!, 'Người lạ 2');
    });
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    await flushAsync();
    expect(view.container.querySelector('[data-testid="assignee-suggestion"]')).toBeNull();
    expect(seatSelect().value).toBe('');

    await act(async () => {
      seedWithSeats([makeItem({ who: 'Người lạ 2', whoUserId: null, positions: [], suggestion: null })]);
    });
    await flushAsync();

    expect(view.container.querySelector('[data-testid="assignee-suggestion"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="assignee-ask-button"]')).not.toBeNull();
    expect(seatSelect().value).toBe('');

    // Editing to a suggestion with multiple seats also clears prior single-seat selection.
    await act(async () => {
      seedWithSeats([
        makeItem({
          who: 'Nam 2 ghế',
          whoUserId: null,
          positions: [],
          suggestion: {
            userId: READER_NAM,
            name: 'Anh Nam',
            source: 'attendee',
            positions: [
              { id: SEAT_NAM, title: 'Bán hàng' },
              { id: SEAT_NAM_ALT, title: 'Hỗ trợ' },
            ],
          },
        }),
      ]);
    });
    await flushAsync();
    expect(seatSelect().value).toBe('');
  });

  it('guards bulk acceptClean and publish while any action item has an active or pending inline edit (issue 9485)', async () => {
    let resolveEdit: ((v: { itemId: string }) => void) | null = null;
    state.editHandler = () =>
      new Promise((resolve) => {
        resolveEdit = resolve;
      });
    seedResultsQueries(
      [
        makeItem({
          id: ITEM_ID,
          stage: 'draft',
          status: 'suggested',
          clean: true,
          positions: [{ id: 'seat-lan', title: 'Kế toán' }],
        }),
      ],
      'member',
      true,
    );
    const view = mountResults('en');
    await view.render();

    const acceptCleanBtn = () => view.container.querySelector('[data-testid="accept-clean-button"]')!;
    const publishBtn = () => view.container.querySelector('[data-testid="publish-results-button"]')!;

    expect(acceptCleanBtn().disabled).toBe(false);
    expect(publishBtn().disabled).toBe(false);

    // Open inline edit: both bulk acceptClean and publish must be disabled and guarded.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });

    expect(acceptCleanBtn().disabled).toBe(true);
    expect(publishBtn().disabled).toBe(true);
    expect(view.container.querySelector('[data-testid="action-item-edit-bulk-guard"]')?.textContent).toBe(
      en.meetings.results.editPendingBulkGuard,
    );
    expect(view.container.querySelector('[data-testid="publish-item-edit-guard"]')?.textContent).toBe(
      en.meetings.results.editPendingBulkGuard,
    );

    await act(async () => {
      clickNode(acceptCleanBtn());
      clickNode(publishBtn());
    });
    expect(state.acceptCleanCalls).toHaveLength(0);
    expect(state.publishCalls).toHaveLength(0);

    // Submit and hold pending: both buttons stay disabled while editMutation.isPending is true.
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-title"]')!, 'Sửa trước khi chia sẻ');
    });
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    expect(acceptCleanBtn().disabled).toBe(true);
    expect(publishBtn().disabled).toBe(true);

    // Complete edit: buttons become enabled again.
    await act(async () => {
      resolveEdit?.({ itemId: ITEM_ID });
    });
    await flushAsync();
    expect(acceptCleanBtn().disabled).toBe(false);
    expect(publishBtn().disabled).toBe(false);
    expect(view.container.querySelector('[data-testid="action-item-edit-bulk-guard"]')).toBeNull();
  });

  it('preserves open edit draft on transient refetch failure after DRAFT_STALE while clearing on access revocation (issue 9485)', async () => {
    expect(isMeetingResultsAccessRevokedError({ code: 'MEETING_NOT_FOUND', status: 404 })).toBe(true);
    expect(isMeetingResultsAccessRevokedError({ code: 'FORBIDDEN', status: 403 })).toBe(true);
    expect(isMeetingResultsAccessRevokedError({ code: 'MODULE_OFF', status: 404 })).toBe(true);
    expect(isMeetingResultsAccessRevokedError({ code: 'SERVICE_UNAVAILABLE', status: 503 })).toBe(false);
    expect(isMeetingResultsAccessRevokedError(new Error('Network down'))).toBe(false);

    const initialResults: Results = {
      meetingId: MEETING_ID,
      isRecorder: true,
      draft: null,
      published: null,
      items: [makeItem({ updatedAt: '2026-12-16T08:00:00.000Z' })],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };
    let getOutcome: 'ok' | 'transient' | 'not-found' | 'forbidden' | 'module-off' = 'ok';
    state.resultsGetHandler = async () => {
      if (getOutcome === 'transient') {
        throw Object.assign(new Error('Temporary upstream outage'), { code: 'SERVICE_UNAVAILABLE', status: 503 });
      }
      if (getOutcome === 'not-found') {
        throw Object.assign(new Error('Meeting not found'), { code: 'MEETING_NOT_FOUND', status: 404 });
      }
      if (getOutcome === 'forbidden') {
        throw Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403 });
      }
      if (getOutcome === 'module-off') {
        throw Object.assign(new Error('Module disabled'), { code: 'MODULE_OFF', status: 404 });
      }
      return initialResults;
    };
    state.editHandler = async () => {
      throw Object.assign(new Error('Draft stale'), { code: 'DRAFT_STALE', status: 409 });
    };

    seedResultsQueries(initialResults.items, 'member', true);
    const view = mountResults('en');
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-button"]')!);
    });
    await act(async () => {
      setInputValue(view.container.querySelector('[data-testid="action-item-edit-title"]')!, 'Bản nháp quan trọng');
    });

    // Next refetch after DRAFT_STALE fails transiently with 503.
    getOutcome = 'transient';
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="action-item-edit-form"]')!);
    });
    await flushAsync();

    expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="action-item-edit-title"]')?.value).toBe('Bản nháp quan trọng');
    expect(view.container.querySelector('[data-testid="action-item-edit-reload"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="meeting-results-refetch-error"]')?.textContent).toContain(
      'Temporary upstream outage',
    );

    // Clicking Reload latest while still transient preserves the open draft too.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="action-item-edit-reload"]')!);
    });
    await flushAsync();
    expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="action-item-edit-title"]')?.value).toBe('Bản nháp quan trọng');

    // When access is revoked (MEETING_NOT_FOUND / FORBIDDEN / MODULE_OFF), results data and draft clear without re-fetching audited redactCandidates.
    let redactCallsDuringRevocation = 0;
    state.redactCandidatesHandler = async () => {
      redactCallsDuringRevocation += 1;
      return { meetingId: MEETING_ID, candidates: [], truncated: false };
    };
    for (const revoked of ['not-found', 'forbidden', 'module-off'] as const) {
      getOutcome = 'ok';
      await act(async () => {
        await state.client.refetchQueries({ queryKey: ['meetings', 'results', 'get', { meetingId: MEETING_ID }] });
      });
      await flushAsync();
      expect(view.container.querySelector('[data-testid="meeting-results"]')).not.toBeNull();
      const beforeRevokeCalls = redactCallsDuringRevocation;

      getOutcome = revoked;
      await act(async () => {
        await state.client.refetchQueries({ queryKey: ['meetings', 'results', 'get', { meetingId: MEETING_ID }] });
      });
      await flushAsync();
      expect(view.container.querySelector('[data-testid="meeting-results"]')).toBeNull();
      expect(view.container.querySelector('[data-testid="action-item-edit-form"]')).toBeNull();
      expect(redactCallsDuringRevocation).toBe(beforeRevokeCalls);
    }
  });
});

describe('MeetingDetailPage manual meeting title rename (issue 9460)', () => {
  const { domHarness, install } = createMeetingDomHarness(() => `/acme/meetings/${state.meetingId}`);

  beforeEach(() => {
    state.client.clear();
    state.editCalls = [];
    state.acceptCalls = [];
    state.acceptCleanCalls = [];
    state.publishCalls = [];
    state.assigneeSuggestHandler = null;
    state.resultsGetHandler = null;
    state.redactCandidatesHandler = null;
    state.renameCalls = [];
    state.renameHandler = null;
    state.invalidatedKeys = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountDetailPage(locale: 'en' | 'vi' = 'en') {
    const body = install();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            <MeetingDetailPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return { container, root };
  }

  it('shows manual rename control beside h1 even with AI off and no transcript, and hides it for viewers and non-recorders', async () => {
    seedDetailPageQueries(makeMeetingDetail({ hasTranscript: false, isRecorder: true }), 'member');
    const { container } = await mountDetailPage('en');

    // AI-off notice is rendered and title-suggest is absent, yet manual rename is present next to h1.
    expect(container.textContent).toContain(en.meetings.detail.aiOffCardTitle);
    expect(container.querySelector('[data-testid="title-suggest-run"]')).toBeNull();
    const h1 = container.querySelector('h1');
    expect(h1?.textContent).toBe('Họp giao ban tuần');
    const renameBtn = container.querySelector('[data-testid="meeting-rename-button"]');
    expect(renameBtn).not.toBeNull();
    expect(renameBtn?.className).toContain('max-md:min-h-11');

    // Viewer cannot rename.
    await act(async () => {
      seedDetailPageQueries(makeMeetingDetail({ hasTranscript: false, isRecorder: true }), 'viewer');
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="meeting-rename-button"]')).toBeNull();

    // Non-recorder member cannot rename.
    await act(async () => {
      seedDetailPageQueries(makeMeetingDetail({ hasTranscript: false, isRecorder: false }), 'owner');
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="meeting-rename-button"]')).toBeNull();
  });

  it('opens inline input with focus, saves via Enter, invalidates detail & list queries, and restores focus', async () => {
    seedDetailPageQueries(makeMeetingDetail({ hasTranscript: false, isRecorder: true }), 'member');
    const { container } = await mountDetailPage('en');

    const trigger = container.querySelector('[data-testid="meeting-rename-button"]')!;
    await act(async () => {
      clickNode(trigger);
    });

    const form = container.querySelector('[data-testid="meeting-rename-form"]')!;
    const input = container.querySelector('[data-testid="meeting-rename-input"]')!;
    const saveBtn = container.querySelector('[data-testid="meeting-rename-save"]')!;
    const cancelBtn = container.querySelector('[data-testid="meeting-rename-cancel"]')!;
    expect(form).not.toBeNull();
    expect(input.value).toBe('Họp giao ban tuần');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(input);
    expect(saveBtn.className).toContain('max-md:min-h-11');
    expect(cancelBtn.className).toContain('max-md:min-h-11');

    await act(async () => {
      setInputValue(input, '  Chốt\u200B báo  giá Q4  ');
    });
    await act(async () => {
      keyDownNode(input, 'Enter');
    });
    await flushAsync();

    expect(state.renameCalls).toEqual([{ meetingId: MEETING_ID, title: 'Chốt báo giá Q4' }]);
    const keyStrings = state.invalidatedKeys.map((k) => JSON.stringify(k));
    expect(keyStrings).toContain(`["meetings","get",{"meetingId":"${MEETING_ID}"}]`);
    expect(keyStrings).toContain('["meetings","list"]');
    expect(keyStrings).toContain('["meetings","actionItems","openList"]');
    expect(keyStrings).toContain(`["meetings","transcript","redactCandidates",{"meetingId":"${MEETING_ID}"}]`);
    expect(container.querySelector('[data-testid="meeting-rename-form"]')).toBeNull();
    expect(container.querySelector('h1')?.textContent).toBe('Chốt báo giá Q4');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(
      container.querySelector('[data-testid="meeting-rename-button"]'),
    );
  });

  it('cancels on Escape, validates empty and over-limit titles, and resets draft when meeting changes', async () => {
    seedDetailPageQueries(makeMeetingDetail({ hasTranscript: false, isRecorder: true }), 'member');
    const { container } = await mountDetailPage('en');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-rename-button"]')!);
    });
    const input = container.querySelector('[data-testid="meeting-rename-input"]')!;

    // Empty / whitespace blocked.
    await act(async () => {
      setInputValue(input, '   \u200B  ');
    });
    expect(container.querySelector('[data-testid="meeting-rename-save"]')?.disabled).toBe(true);
    await act(async () => {
      keyDownNode(input, 'Enter');
    });
    expect(state.renameCalls).toHaveLength(0);
    expect(container.textContent).toContain(en.meetings.detail.renameEmpty);

    // Over max length blocked with aria-invalid + aria-describedby.
    await act(async () => {
      setInputValue(input, 'a'.repeat(MEETING_TITLE_MAX + 5));
    });
    expect(container.querySelector('[data-testid="meeting-rename-save"]')?.disabled).toBe(true);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const renameDescribed = input.getAttribute('aria-describedby');
    expect(renameDescribed).toBeTruthy();
    expect(container.querySelector(`[id="${renameDescribed}"]`)?.textContent).toContain(
      en.meetings.detail.renameTooLong.replace('{max}', String(MEETING_TITLE_MAX)),
    );

    // IME composition ignores Enter and Escape until composition finishes.
    await act(async () => {
      setInputValue(input, 'Tên hợp lệ');
      keyDownNode(input, 'Enter', true);
      keyDownNode(container.querySelector('[data-testid="meeting-rename-form"]')!, 'Escape', true);
    });
    expect(state.renameCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="meeting-rename-form"]')).not.toBeNull();

    // Escape cancels and restores focus to trigger.
    await act(async () => {
      keyDownNode(container.querySelector('[data-testid="meeting-rename-form"]')!, 'Escape');
    });
    expect(container.querySelector('[data-testid="meeting-rename-form"]')).toBeNull();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(
      container.querySelector('[data-testid="meeting-rename-button"]'),
    );

    // Failed rename keeps form open with user input and returns focus to input once pending clears.
    state.renameHandler = async () => {
      throw Object.assign(new Error('Rename failed'), { code: 'FORBIDDEN', status: 403 });
    };
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-rename-button"]')!);
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="meeting-rename-input"]')!, 'Tên bị từ chối');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="meeting-rename-form"]')!);
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="meeting-rename-input"]')?.value).toBe('Tên bị từ chối');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(
      container.querySelector('[data-testid="meeting-rename-input"]'),
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-rename-cancel"]')!);
    });
    state.renameHandler = null;

    // Re-open and switch meeting/title externally (e.g. Vy suggestion or route change): draft resets cleanly.
    const body = (globalThis.document as unknown as { body: FakeDomNode }).body;
    const standalone = new FakeDomNode(1, 'div');
    body.appendChild(standalone);
    const standaloneRoot = createRoot(standalone as unknown as Element);
    await act(async () => {
      standaloneRoot.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <MeetingTitleRename meetingId={MEETING_ID} title="Tên ban đầu" canRename />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      clickNode(standalone.querySelector('[data-testid="meeting-rename-button"]')!);
    });
    await act(async () => {
      setInputValue(standalone.querySelector('[data-testid="meeting-rename-input"]')!, 'Nháp chưa lưu');
    });
    await act(async () => {
      standaloneRoot.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <MeetingTitleRename meetingId={MEETING_ID_2} title="Cuộc họp khác" canRename />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    expect(standalone.querySelector('[data-testid="meeting-rename-form"]')).toBeNull();
    await act(async () => {
      clickNode(standalone.querySelector('[data-testid="meeting-rename-button"]')!);
    });
    expect(standalone.querySelector('[data-testid="meeting-rename-input"]')?.value).toBe('Cuộc họp khác');
    await act(async () => {
      standaloneRoot.unmount();
    });
  });

  it('invalidates redactCandidates on manual title rename so RedactionNudge surfaces PII added to draft title (issue 9485)', async () => {
    let hasPiiInTitle = false;
    state.redactCandidatesHandler = async () => ({
      meetingId: MEETING_ID,
      candidates: hasPiiInTitle
        ? [
            {
              surface: 'meeting.title',
              targetId: MEETING_ID,
              decisionIndex: null,
              kind: 'phone',
              startPos: 13,
              endPos: 23,
              matchText: '0901234567',
              version: 'v2',
              startSeconds: null,
            },
          ]
        : [],
      truncated: false,
    });
    state.renameHandler = async (input) => {
      hasPiiInTitle = String(input.title ?? '').includes('0901234567');
      return { meetingId: MEETING_ID, title: String(input.title ?? '') };
    };

    seedDetailPageQueries(makeMeetingDetail({ title: 'Họp giao ban tuần', hasTranscript: false, isRecorder: true }), 'member');
    const { container } = await mountDetailPage('en');
    await flushAsync();

    // Before adding PII to the draft title, no candidate nudge is shown.
    expect(container.querySelector('[data-testid="redaction-detail-nudge"]')).toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-rename-button"]')!);
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="meeting-rename-input"]')!, 'Họp chốt số 0901234567');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="meeting-rename-form"]')!);
    });
    await flushAsync();

    expect(state.invalidatedKeys.map((k) => JSON.stringify(k))).toContain(
      `["meetings","transcript","redactCandidates",{"meetingId":"${MEETING_ID}"}]`,
    );
    const nudge = container.querySelector('[data-testid="redaction-detail-nudge"]');
    expect(nudge).not.toBeNull();
    expect(nudge?.textContent).toContain('1');
  });
});

describe('inline edit & rename vi/en i18n parity (issue 9460)', () => {
  it('provides paired non-empty strings <= 140 chars without em/en dashes', () => {
    const resultKeys = [
      'edit',
      'editItemAria',
      'editFormLabel',
      'editSave',
      'editCancel',
      'editSaved',
      'editTitleEmpty',
      'editTitleTooLong',
      'editConflict',
      'editLocked',
      'editReloadLatest',
      'editPendingBulkGuard',
    ] as const;
    const detailKeys = [
      'renameButton',
      'renameAria',
      'renameInputLabel',
      'renameSave',
      'renameCancel',
      'renamed',
      'renameEmpty',
      'renameTooLong',
    ] as const;

    for (const k of resultKeys) {
      const viText = viMessages.meetings.results[k];
      const enText = en.meetings.results[k];
      expect(viText.trim().length).toBeGreaterThan(0);
      expect(enText.trim().length).toBeGreaterThan(0);
      expect(viText.length).toBeLessThanOrEqual(140);
      expect(enText.length).toBeLessThanOrEqual(140);
      expect(viText).not.toMatch(/[\u2013\u2014]/);
      expect(enText).not.toMatch(/[\u2013\u2014]/);
    }

    for (const k of detailKeys) {
      const viText = viMessages.meetings.detail[k];
      const enText = en.meetings.detail[k];
      expect(viText.trim().length).toBeGreaterThan(0);
      expect(enText.trim().length).toBeGreaterThan(0);
      expect(viText.length).toBeLessThanOrEqual(140);
      expect(enText.length).toBeLessThanOrEqual(140);
      expect(viText).not.toMatch(/[\u2013\u2014]/);
      expect(enText).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
