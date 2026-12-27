// SPDX-License-Identifier: AGPL-3.0-only
// Component & integration tests for MeetingCarryoverPrepCard, MeetingBrief non-series contextHistory prep,
// TodayAgenda / UpcomingAgenda compact carryover mounting, and MeetingRecordPage pending carryover banner (#12886).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NOTES_BODY_MAX,
  type AgendaEvent,
  type AgendaPrep,
  type BriefFacts,
  type MeetingContextHistory,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  readPendingCarryoverAgenda,
  savePendingCarryoverAgenda,
} from '../src/lib/meeting-carryover-prep.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_LAN = '22222222-2222-4222-8222-222222222222';
const MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01';
const PREV_MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02';
const AGENDA_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a03';
const PROJECT_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a04';
const NOW_MS = Date.parse('2026-12-20T02:00:00.000Z');

const EMPTY_BRIEF: BriefFacts = {
  empty: true,
  previous: null,
  decisions: [],
  items: [],
  customer: null,
  deals: [],
  supplier: null,
  receivable: null,
  sign: null,
};

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  phase: 'recording' as 'idle' | 'starting' | 'recording' | 'paused' | 'uploading',
  recordSearch: {} as { title?: string; agendaId?: string; partyId?: string },
  notesBody: '',
  notesUpdatedAt: '2026-12-20T01:00:00.000Z' as string | null,
  notesGetCalls: [] as unknown[],
  notesSaveCalls: [] as Array<{ meetingId: string; body: string; basedOn?: string | null }>,
  notesSaveError: null as unknown,
  notesSaveDeferred: null as {
    promise: Promise<{ meetingId: string; saved: boolean; updatedAt: string | null }>;
    resolve: (value: { meetingId: string; saved: boolean; updatedAt: string | null }) => void;
  } | null,
  briefFacts: null as BriefFacts | null,
  contextHistory: null as MeetingContextHistory | null,
  agendaList: { enabled: true, events: [] as AgendaEvent[] },
  agendaPrep: { enabled: true, items: [] } as AgendaPrep,
  isRecorder: true,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => state.recordSearch,
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) =>
      h(
        'a',
        {
          href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''),
          'data-search': JSON.stringify(search ?? {}),
          ...rest,
        },
        children,
      ),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'] }),
}));

vi.mock('../src/lib/recording-controller.ts', () => {
  let cached = {
    phase: state.phase,
    error: null as string | null,
    busyId: null as string | null,
    withVideo: false,
    liveNotes: false,
    slug: 'acme' as string | null,
    meetingId: MEETING_ID as string | null,
    stream: null as MediaStream | null,
  };
  return {
    getRecorderSnapshot: () => {
      if (cached.phase !== state.phase) {
        cached = { ...cached, phase: state.phase, meetingId: state.phase === 'idle' ? null : MEETING_ID };
      }
      return cached;
    },
    subscribeRecorder: () => () => undefined,
    recorderElapsedMs: () => 30_000,
    isOwnRecording: () => false,
    clearRecorderError: vi.fn(),
    startRecording: vi.fn(),
    pauseOrResume: vi.fn(),
    stop: vi.fn(),
    uploadRecording: vi.fn(),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (value: string) => value.slice(0, 10),
    time: (value: string) => value.slice(11, 16),
    weekdayShort: () => 'CN',
    dayMonth: (value: string) => value.slice(5, 10),
    aiAmount: (value: string) => `$${value}`,
    number: (value: number | bigint | string) => String(value),
    money: (value: string, currency?: string) => (currency ? `${value} ${currency}` : `${value} VND`),
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false },
      mutations: { retry: false },
    },
  });
  state.queryClient = qc;

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const hasInput = opts?.input !== undefined && Object.keys(opts.input).length > 0;
            return {
              queryKey: hasInput ? [...path, opts?.input] : path,
              queryFn: async () => {
                if (route === 'org.get') {
                  return {
                    id: 'o1',
                    name: 'Acme',
                    slug: 'acme',
                    role: 'owner',
                    permissions: [],
                    members: [{ userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' }],
                  };
                }
                if (route === 'me.get') {
                  return { userId: USER_LAN };
                }
                if (route === 'meetings.get') {
                  return { id: MEETING_ID, isRecorder: state.isRecorder };
                }
                if (route === 'meetings.brief.facts') {
                  return state.briefFacts ?? EMPTY_BRIEF;
                }
                if (route === 'meetings.brief.status') {
                  return { enabled: false, reason: 'off', estimate: null };
                }
                if (route === 'meetings.series.contextHistory') {
                  return (
                    state.contextHistory ?? {
                      meetingId: MEETING_ID,
                      scopes: [],
                      meetings: [],
                      hasMore: false,
                      totalDecisions: 0,
                      totalOpenItems: 0,
                    }
                  );
                }
                if (route === 'meetings.series.openItems') {
                  return { inSeries: false, previous: null, items: [] };
                }
                if (route === 'meetings.agenda.list') {
                  return state.agendaList;
                }
                if (route === 'meetings.agenda.prep') {
                  return state.agendaPrep;
                }
                if (route === 'calendar.providers') {
                  return ['google_calendar'];
                }
                if (route === 'meetings.results.notesGet') {
                  return { meetingId: MEETING_ID, body: state.notesBody, updatedAt: state.notesUpdatedAt };
                }
                if (route === 'meetings.results.summaryStatus') {
                  return { meetingId: MEETING_ID, enabled: false, reason: 'off' };
                }
                if (route === 'meetings.consentPolicy.get') {
                  return { policy: 'standard' };
                }
                if (route === 'meetings.list' || route === 'meetingPlatform.recordings') {
                  return [];
                }
                if (route === 'meetings.briefDraft.list') {
                  return { drafts: [] };
                }
                if (route === 'ai.meter') {
                  return { aiOn: false, state: 'ok', resetAt: null, percent: null };
                }
                if (route === 'crm.contacts.meetingFacts') {
                  return { targetKind: 'agenda', targetId: AGENDA_ID, wordsAllowed: true, contacts: [] };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.results.notesGet') {
              state.notesGetCalls.push(input ?? null);
              return { meetingId: MEETING_ID, body: state.notesBody, updatedAt: state.notesUpdatedAt };
            }
            if (route === 'meetings.results.notesSave') {
              const payload = input as { meetingId: string; body: string; basedOn?: string | null };
              state.notesSaveCalls.push(payload);
              if (state.notesSaveDeferred) {
                const pending = state.notesSaveDeferred;
                state.notesSaveDeferred = null;
                return pending.promise;
              }
              if (state.notesSaveError) throw state.notesSaveError;
              state.notesBody = payload.body;
              state.notesUpdatedAt = `2026-12-20T02:00:0${state.notesSaveCalls.length}.000Z`;
              return { meetingId: payload.meetingId, saved: payload.body !== '', updatedAt: state.notesUpdatedAt };
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: qc,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    uploadMeetingMedia: vi.fn(),
    sendLiveChunk: vi.fn(),
    assembleLivePieces: vi.fn(),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingCarryoverPrepCard } = await import('../src/components/meeting-carryover-prep-card.tsx');
const { MeetingBrief } = await import('../src/components/meeting-brief.tsx');
const { UpcomingAgenda } = await import('../src/components/meeting-agenda.tsx');
const { MeetingRecordPage } = await import('../src/routes/meeting-record.tsx');

function makeItem(over: Partial<SeriesOpenItem> = {}): SeriesOpenItem {
  return {
    id: 'i1',
    title: 'Gửi báo giá cập nhật',
    who: 'Lan',
    whoUserId: USER_LAN,
    assigneeSeat: null,
    when: 'thứ sáu',
    whenDate: '2026-12-18',
    assigned: true,
    taskStatus: 'in_progress',
    due: '2026-12-18T10:00:00+07:00',
    ...over,
  };
}

function makeBrief(over: Partial<BriefFacts> = {}): BriefFacts {
  return {
    empty: false,
    previous: {
      meetingId: PREV_MEETING_ID,
      title: 'Họp giao ban tuần 50',
      startedAt: '2026-12-14T02:00:00.000Z',
    },
    decisions: ['Chốt giá gói triển khai'],
    items: [
      makeItem(),
      makeItem({
        id: 'i2',
        title: 'Chốt tài khoản thử nghiệm',
        due: '2026-12-22T10:00:00+07:00',
        whenDate: '2026-12-22',
      }),
    ],
    customer: null,
    deals: [],
    supplier: null,
    receivable: null,
    sign: null,
    ...over,
  };
}

function makeContextHistory(): MeetingContextHistory {
  return {
    meetingId: MEETING_ID,
    scopes: [{ kind: 'project', targetId: PROJECT_ID, label: 'Dự án ERP' }],
    meetings: [
      {
        meetingId: PREV_MEETING_ID,
        title: 'Khảo sát kỹ thuật ERP',
        startedAt: '2026-12-16T03:00:00.000Z',
        matchedScopes: [{ kind: 'project', targetId: PROJECT_ID, label: 'Dự án ERP' }],
        decisions: ['Dùng API v2'],
        openItems: [
          makeItem({
            id: 'ctx-1',
            title: 'Bàn giao môi trường staging',
            due: '2026-12-17T09:00:00+07:00',
            whenDate: '2026-12-17',
          }),
        ],
      },
    ],
    hasMore: false,
    totalDecisions: 1,
    totalOpenItems: 1,
  };
}

function wrap(ui: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={state.queryClient}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {ui}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 50): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function installFakeSessionStorage(): Map<string, string> {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis.window, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  });
  return store;
}

describe('MeetingCarryoverPrepCard & integrations (#12886)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.phase = 'recording';
    state.recordSearch = {};
    state.notesBody = '';
    state.notesUpdatedAt = '2026-12-20T01:00:00.000Z';
    state.notesGetCalls = [];
    state.notesSaveCalls = [];
    state.notesSaveError = null;
    state.notesSaveDeferred = null;
    state.briefFacts = null;
    state.contextHistory = null;
    state.agendaList = { enabled: true, events: [] };
    state.agendaPrep = { enabled: true, items: [] };
    state.isRecorder = true;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders nothing when model is empty and shows summary pills, checkboxes, mobile 44px targets, and zero non-Vy buttons when populated', () => {
    const emptyHtml = renderToStaticMarkup(wrap(<MeetingCarryoverPrepCard slug="acme" brief={EMPTY_BRIEF} nowMs={NOW_MS} />));
    expect(emptyHtml).toBe('');

    const html = renderToStaticMarkup(
      wrap(
        <MeetingCarryoverPrepCard
          slug="acme"
          meetingId={MEETING_ID}
          isRecorder
          brief={makeBrief()}
          nowMs={NOW_MS}
        />,
      ),
    );
    expect(html).toContain('data-testid="meeting-carryover-prep-card"');
    expect(html).toContain('1 quá hạn');
    expect(html).toContain('1 việc mở');
    expect(html).toContain('1 quyết định');
    expect(html).toContain('Đưa vào ghi chú họp');
    expect(html).toContain('Sao chép chương trình');
    expect(html).toContain('max-md:min-h-11');
    // Strict Vy-only rule: never any non-Vy coworker buttons
    expect(html).not.toMatch(/Hỏi (Ly|Uy|Dy|My|Ty)/i);

    // Non-recorder does not see "Đưa vào ghi chú họp"
    const viewerHtml = renderToStaticMarkup(
      wrap(
        <MeetingCarryoverPrepCard
          slug="acme"
          meetingId={MEETING_ID}
          isRecorder={false}
          brief={makeBrief()}
          nowMs={NOW_MS}
        />,
      ),
    );
    expect(viewerHtml).not.toContain('data-testid="carryover-prep-add-notes"');
    expect(viewerHtml).toContain('data-testid="carryover-prep-copy"');
  });

  it('supports 1-click "Đưa vào ghi chú họp", handles NOTES_STALE (409) retry, and copies agenda with aria-live status', async () => {
    domHarness.installScopedDom();
    const copied: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      },
    });

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        wrap(
          <MeetingCarryoverPrepCard
            slug="acme"
            meetingId={MEETING_ID}
            isRecorder
            brief={makeBrief()}
            nowMs={NOW_MS}
          />,
        ),
      );
    });

    // 1. Copy agenda updates polite live region
    const copyBtn = container.querySelector('[data-testid="carryover-prep-copy"]')!;
    await act(async () => {
      clickNode(copyBtn);
    });
    await waitUntil(() => copied.length === 1, 'clipboard write');
    expect(copied[0]).toContain('## Chương trình kế thừa');
    expect(container.querySelector('[data-testid="carryover-prep-copy-status"]')?.textContent).toContain('Đã sao chép');

    // 2. First notesSave fails with NOTES_STALE (409) -> shows retry button
    state.notesSaveError = Object.assign(new Error('stale'), { code: 'NOTES_STALE', status: 409 });
    const addBtn = container.querySelector('[data-testid="carryover-prep-add-notes"]')!;
    await act(async () => {
      clickNode(addBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="carryover-prep-retry-notes"]') !== null,
      'stale retry button',
    );
    expect(state.notesSaveCalls).toHaveLength(1);

    // 3. Clicking Retry succeeds and appends to notes
    state.notesSaveError = null;
    state.notesBody = 'Ghi chú có sẵn';
    const retryBtn = container.querySelector('[data-testid="carryover-prep-retry-notes"]')!;
    await act(async () => {
      clickNode(retryBtn);
    });
    await waitUntil(() => state.notesSaveCalls.length === 2, 'retry save call');
    expect(state.notesSaveCalls[1]!.body).toContain('Ghi chú có sẵn');
    expect(state.notesSaveCalls[1]!.body).toContain('Gửi báo giá cập nhật');
    expect(container.querySelector('[data-testid="carryover-prep-notes-feedback"]')?.textContent).toContain(
      'Đã đưa chương trình kế thừa vào ghi chú họp.',
    );

    // 4. Clicking again detects idempotent "already in notes" without a 3rd notesSave
    await act(async () => {
      clickNode(container.querySelector('[data-testid="carryover-prep-add-notes"]')!);
    });
    await waitUntil(
      () =>
        (container.querySelector('[data-testid="carryover-prep-notes-feedback"]')?.textContent ?? '').includes(
          'đã có sẵn',
        ),
      'already feedback',
    );
    expect(state.notesSaveCalls).toHaveLength(2);

    // 5. Collapse & expand toggle updates aria-expanded
    const toggle = container.querySelector('[data-testid="carryover-prep-toggle"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      clickNode(toggle);
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="carryover-prep-panel"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('renders Smart Pre-Meeting Prep in MeetingBrief for non-series meetings with Customer/Project/Deal contextHistory', async () => {
    domHarness.installScopedDom();
    state.briefFacts = EMPTY_BRIEF;
    state.contextHistory = makeContextHistory();
    state.queryClient.setQueryData(['meetings', 'get', { meetingId: MEETING_ID }], {
      id: MEETING_ID,
      isRecorder: true,
    });

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(wrap(<MeetingBrief slug="acme" meetingId={MEETING_ID} />));
    });

    await waitUntil(
      () => container.querySelector('[data-testid="meeting-carryover-prep-card"]') !== null,
      'context-history prep card in MeetingBrief',
    );
    expect(container.querySelector('[data-testid="meeting-brief"]')).not.toBeNull();
    expect(container.textContent).toContain('Bàn giao môi trường staging');
    expect(container.querySelector('[data-testid="carryover-prep-add-notes"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('mounts compact carryover card in UpcomingAgenda and stages scoped sessionStorage handoff on "Tạo chương trình & Ghi họp"', async () => {
    domHarness.installScopedDom();
    const store = installFakeSessionStorage();
    state.queryClient.setQueryData(['me', 'get'], { userId: USER_LAN });
    state.agendaList = {
      enabled: true,
      events: [
        {
          id: AGENDA_ID,
          title: 'Họp giao ban tuần 51',
          startsAt: '2026-12-20T02:20:00.000Z',
          endsAt: '2026-12-20T03:00:00.000Z',
          timeZone: 'Asia/Ho_Chi_Minh',
          joinUrl: 'https://meet.google.com/abc-defg-hij',
          invitees: 3,
          meetingId: null,
        },
      ],
    };
    state.agendaPrep = {
      enabled: true,
      items: [
        {
          agendaId: AGENDA_ID,
          previousMeetingId: PREV_MEETING_ID,
          previousMeetingTitle: 'Họp giao ban tuần 50',
          previousMeetingDate: '2026-12-14T02:00:00.000Z',
          decisions: ['Chốt quy trình mới'],
          openActions: [{ title: 'Gửi báo giá cập nhật', dueDate: '2026-12-18' }],
        },
      ],
    };

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(wrap(<UpcomingAgenda slug="acme" nowMs={NOW_MS} />));
    });

    await waitUntil(
      () => container.querySelector('[data-testid="carryover-prep-record-cta"]') !== null,
      'record CTA inside upcoming prep',
    );
    const prepToggle = container.querySelector('[data-testid="meeting-upcoming-prep-toggle"]')!;
    expect(prepToggle.getAttribute('aria-expanded')).toBe('true');

    const recordCta = container.querySelector('[data-testid="carryover-prep-record-cta"]')!;
    expect(recordCta.getAttribute('href')).toBe('/acme/meetings/record');
    expect(recordCta.getAttribute('data-search')).toContain(AGENDA_ID);

    await act(async () => {
      clickNode(recordCta);
    });
    expect(store.size).toBe(1);
    const saved = readPendingCarryoverAgenda({
      orgSlug: 'acme',
      userId: USER_LAN,
      agendaId: AGENDA_ID,
      nowMs: NOW_MS,
    });
    expect(saved?.markdown).toContain('Gửi báo giá cập nhật');

    await act(async () => {
      root.unmount();
    });
  });

  it('inserts staged carryover agenda in MeetingRecordPage without clobbering user notes and clears storage once saved', async () => {
    domHarness.installScopedDom();
    installFakeSessionStorage();
    state.recordSearch = { agendaId: AGENDA_ID, title: 'Họp giao ban tuần 51' };
    state.notesBody = 'Ghi chú đầu buổi của người dùng';
    state.notesUpdatedAt = '2026-12-20T01:55:00.000Z';

    savePendingCarryoverAgenda({
      orgSlug: 'acme',
      userId: USER_LAN,
      agendaId: AGENDA_ID,
      eventTitle: 'Họp giao ban tuần 51',
      markdown: '## Chương trình kế thừa: Họp giao ban tuần 51\n- [ ] Gửi báo giá cập nhật',
      itemCount: 1,
    });

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(wrap(<MeetingRecordPage />));
    });

    await waitUntil(
      () => container.querySelector('[data-testid="record-pending-carryover-banner"]') !== null,
      'pending carryover banner on record page',
    );
    const insertBtn = container.querySelector('[data-testid="record-insert-carryover"]')!;
    await act(async () => {
      clickNode(insertBtn);
    });

    await waitUntil(() => state.notesSaveCalls.length === 1, 'serialized notesSave on insert');
    expect(state.notesSaveCalls[0]!.body).toContain('Ghi chú đầu buổi của người dùng');
    expect(state.notesSaveCalls[0]!.body).toContain('## Chương trình kế thừa: Họp giao ban tuần 51');
    expect(state.notesSaveCalls[0]!.body).toContain('- [ ] Gửi báo giá cập nhật');

    await waitUntil(
      () => container.querySelector('[data-testid="record-pending-carryover-banner"]') === null,
      'banner cleared after successful save',
    );
    expect(
      readPendingCarryoverAgenda({ orgSlug: 'acme', userId: USER_LAN, agendaId: AGENDA_ID }),
    ).toBeNull();
    expect(NOTES_BODY_MAX).toBeGreaterThan(0);

    await act(async () => {
      root.unmount();
    });
  });

  it('keeps pending carryover banner on transient notesSave failure and succeeds on retry without dropping data', async () => {
    domHarness.installScopedDom();
    installFakeSessionStorage();
    state.recordSearch = { agendaId: AGENDA_ID, title: 'Họp giao ban tuần 51' };
    state.notesBody = 'Ghi chú trước đó';
    state.notesUpdatedAt = '2026-12-20T01:55:00.000Z';
    state.notesSaveError = new Error('network hiccup');

    savePendingCarryoverAgenda({
      orgSlug: 'acme',
      userId: USER_LAN,
      agendaId: AGENDA_ID,
      eventTitle: 'Họp giao ban tuần 51',
      markdown: '## Chương trình kế thừa: Họp giao ban tuần 51\n- [ ] Gửi báo giá cập nhật',
      itemCount: 1,
    });

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(wrap(<MeetingRecordPage />));
    });

    await waitUntil(
      () => container.querySelector('[data-testid="record-pending-carryover-banner"]') !== null,
      'pending carryover banner before failed insert',
    );

    // 1st click: save fails transiently -> banner & sessionStorage MUST remain
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-insert-carryover"]')!);
    });
    await waitUntil(() => state.notesSaveCalls.length === 1, 'failed notesSave attempt');
    expect(container.querySelector('[data-testid="record-pending-carryover-banner"]')).not.toBeNull();
    expect(
      readPendingCarryoverAgenda({ orgSlug: 'acme', userId: USER_LAN, agendaId: AGENDA_ID }),
    ).not.toBeNull();

    // 2nd click: network recovers -> flushes dirty draft, dismisses banner, clears sessionStorage
    state.notesSaveError = null;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-insert-carryover"]')!);
    });
    await waitUntil(() => state.notesSaveCalls.length === 2, 'retry notesSave attempt');
    expect(state.notesSaveCalls[1]!.body).toContain('Ghi chú trước đó');
    expect(state.notesSaveCalls[1]!.body).toContain('- [ ] Gửi báo giá cập nhật');
    await waitUntil(
      () => container.querySelector('[data-testid="record-pending-carryover-banner"]') === null,
      'banner cleared after retry succeeds',
    );
    expect(
      readPendingCarryoverAgenda({ orgSlug: 'acme', userId: USER_LAN, agendaId: AGENDA_ID }),
    ).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('refuses direct notesSave on MeetingDetailPage when MeetingNotes has an unsaved dirty draft', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        wrap(
          <div>
            <MeetingCarryoverPrepCard
              slug="acme"
              meetingId={MEETING_ID}
              isRecorder
              brief={makeBrief()}
              nowMs={NOW_MS}
            />
            <div data-testid="meeting-notes">
              <textarea defaultValue="Đang gõ ghi chú chưa lưu" />
              <button type="button" data-testid="meeting-notes-discard">
                Hủy
              </button>
            </div>
          </div>,
        ),
      );
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="carryover-prep-add-notes"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="carryover-prep-dirty-notes"]') !== null,
      'dirty detail notes guard alert',
    );
    expect(state.notesSaveCalls).toHaveLength(0);

    await act(async () => {
      root.unmount();
    });
  });

  it('still invalidates notesGet cache if the prep card unmounts while notesSave is in flight', async () => {
    domHarness.installScopedDom();
    let resolveSave!: (value: { meetingId: string; saved: boolean; updatedAt: string | null }) => void;
    const deferredPromise = new Promise<{ meetingId: string; saved: boolean; updatedAt: string | null }>((res) => {
      resolveSave = res;
    });
    state.notesSaveDeferred = { promise: deferredPromise, resolve: resolveSave };
    const notesKey = ['meetings', 'results', 'notesGet', { meetingId: MEETING_ID }];
    state.queryClient.setQueryData(notesKey, {
      meetingId: MEETING_ID,
      body: '',
      updatedAt: '2026-12-20T01:00:00.000Z',
    });

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        wrap(
          <MeetingCarryoverPrepCard
            slug="acme"
            meetingId={MEETING_ID}
            isRecorder
            brief={makeBrief()}
            nowMs={NOW_MS}
          />,
        ),
      );
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="carryover-prep-add-notes"]')!);
    });
    await waitUntil(() => state.notesSaveCalls.length === 1, 'in-flight notesSave');

    // Unmount card before notesSave resolves
    await act(async () => {
      root.unmount();
    });

    await act(async () => {
      resolveSave({
        meetingId: MEETING_ID,
        saved: true,
        updatedAt: '2026-12-20T02:10:00.000Z',
      });
      await Promise.resolve();
    });

    expect(state.queryClient.getQueryState(notesKey)?.isInvalidated).toBe(true);
  });

  it('routes RecordPrepContext "Đưa vào ghi chú họp" through LiveScratchpad inserter so trailing whitespace and mid-save typing never cause NOTES_STALE', async () => {
    domHarness.installScopedDom();
    installFakeSessionStorage();
    state.recordSearch = { agendaId: AGENDA_ID, title: 'Họp giao ban tuần 51' };
    state.briefFacts = makeBrief();
    state.notesBody = '';
    state.notesUpdatedAt = null;

    const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(wrap(<MeetingRecordPage />));
    });

    await waitUntil(
      () => container.querySelector('[data-testid="record-prep-toggle"]') !== null,
      'record prep context toggle',
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-prep-toggle"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="carryover-prep-add-notes"]') !== null,
      'add to notes button inside RecordPrepContext',
    );

    // Type text with trailing whitespace into LiveScratchpad textarea
    const scratchpadCard = container.querySelector('[data-testid="record-scratchpad"]')!;
    const textarea = scratchpadCard.querySelector('textarea')!;
    await act(async () => {
      valueSetter.call(textarea, 'Ý chính đầu giờ   ');
      textarea.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });

    // Click "Đưa vào ghi chú họp" while holding notesSave in flight, then keep typing mid-save
    let resolveSave!: (value: { meetingId: string; saved: boolean; updatedAt: string | null }) => void;
    const deferredPromise = new Promise<{ meetingId: string; saved: boolean; updatedAt: string | null }>((res) => {
      resolveSave = res;
    });
    state.notesSaveDeferred = { promise: deferredPromise, resolve: resolveSave };

    await act(async () => {
      clickNode(container.querySelector('[data-testid="carryover-prep-add-notes"]')!);
    });
    await waitUntil(() => state.notesSaveCalls.length === 1, 'scratchpad-routed notesSave');
    expect(state.notesSaveCalls[0]!.body).toContain('Ý chính đầu giờ');
    expect(state.notesSaveCalls[0]!.body).toContain('Gửi báo giá cập nhật');

    // User types more while save is in flight
    const midSaveText = `${(textarea as unknown as { value: string }).value}\nGõ thêm khi đang lưu`;
    await act(async () => {
      valueSetter.call(textarea, midSaveText);
      textarea.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });

    await act(async () => {
      state.notesBody = state.notesSaveCalls[0]!.body;
      state.notesUpdatedAt = '2026-12-20T02:20:00.000Z';
      resolveSave({
        meetingId: MEETING_ID,
        saved: true,
        updatedAt: '2026-12-20T02:20:00.000Z',
      });
      await Promise.resolve();
    });

    // Textarea still contains both the inserted carryover block and the mid-save typing with zero NOTES_STALE error
    expect((textarea as unknown as { value: string }).value).toContain('Gửi báo giá cập nhật');
    expect((textarea as unknown as { value: string }).value).toContain('Gõ thêm khi đang lưu');
    expect(container.querySelector('[data-testid="carryover-prep-retry-notes"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('does not offer another meeting staged carryover agenda when search.agendaId changes mid-recording', async () => {
    domHarness.installScopedDom();
    installFakeSessionStorage();
    const OTHER_AGENDA_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a99';
    state.recordSearch = { agendaId: AGENDA_ID, title: 'Họp A' };

    savePendingCarryoverAgenda({
      orgSlug: 'acme',
      userId: USER_LAN,
      agendaId: OTHER_AGENDA_ID,
      eventTitle: 'Họp B',
      markdown: '## Chương trình kế thừa: Họp B\n- [ ] Việc của họp B',
      itemCount: 1,
    });

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(wrap(<MeetingRecordPage />));
    });
    expect(container.querySelector('[data-testid="record-pending-carryover-banner"]')).toBeNull();

    // URL search switches to OTHER_AGENDA_ID while meeting A is still recording
    state.recordSearch = { agendaId: OTHER_AGENDA_ID, title: 'Họp B' };
    await act(async () => {
      root.render(wrap(<MeetingRecordPage />));
    });
    expect(container.querySelector('[data-testid="record-pending-carryover-banner"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
