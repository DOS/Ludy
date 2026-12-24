// SPDX-License-Identifier: AGPL-3.0-only
// Tests for live in-meeting scratchpad, + Mốc [mm:ss] cursor insertion, collapsible prep context, and clickable [mm:ss] seek (#6547).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTES_BODY_MAX, type BriefFacts } from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000647';
const AGENDA_ID = '00000000-0000-4000-8000-000000000648';

const PARTY_ID = '00000000-0000-4000-8000-000000000649';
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

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  phase: 'recording' as 'idle' | 'starting' | 'recording' | 'paused' | 'uploading',
  meetingId: '00000000-0000-4000-8000-000000000647' as string | null,
  liveNotes: false,
  aiOn: false,
  askStatus: null as { enabled: boolean; reason: null | 'off'; estimate: null } | null,
  elapsedMs: 65_000,
  search: {} as { title?: string; partyId?: string; calendarEventId?: string; agendaId?: string },
  briefFacts: null as BriefFacts | null,
  notesBody: '',
  notesUpdatedAt: null as string | null,
  saveCalls: [] as Array<{ meetingId: string; body: string; basedOn?: string | null }>,
  saveError: null as unknown,
  saveHandler: null as ((input: { meetingId: string; body: string; basedOn?: string | null }) => Promise<{ meetingId: string; saved: boolean; updatedAt: string | null }>) | null,
  askCalls: [] as Array<Record<string, unknown>>,
  stopCalls: 0,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => testState.search,
    useNavigate: () => vi.fn(),
    Link: ({ children, to, params: _params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) =>
      h('a', { href: to, ...(rest as object) }, children as never),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'] }),
}));

vi.mock('../src/lib/recording-controller.ts', () => {
  let cachedSnapshot = {
    phase: testState.phase,
    error: null as string | null,
    busyId: null as string | null,
    withVideo: false,
    liveNotes: testState.liveNotes,
    slug: 'acme' as string | null,
    meetingId: testState.meetingId,
    stream: null as MediaStream | null,
  };
  return {
    getRecorderSnapshot: () => {
      if (
        cachedSnapshot.phase !== testState.phase ||
        cachedSnapshot.meetingId !== testState.meetingId ||
        cachedSnapshot.liveNotes !== testState.liveNotes
      ) {
        cachedSnapshot = {
          phase: testState.phase,
          error: null,
          busyId: null,
          withVideo: false,
          liveNotes: testState.liveNotes,
          slug: 'acme',
          meetingId: testState.meetingId,
          stream: null,
        };
      }
      return cachedSnapshot;
    },
    subscribeRecorder: () => () => undefined,
    recorderElapsedMs: () => testState.elapsedMs,
    isOwnRecording: () => false,
    clearRecorderError: vi.fn(),
    startRecording: vi.fn(),
    pauseOrResume: vi.fn(),
    stop: () => {
      testState.stopCalls += 1;
    },
    uploadRecording: vi.fn(),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'meetingPlatform.recordings') {
                  return [];
                }
                if (route === 'meetings.consentPolicy.get') {
                  return { policy: 'standard' };
                }
                if (route === 'me.get') {
                  return { userId: 'u1' };
                }
                if (route === 'meetings.results.notesGet') {
                  return { meetingId: MEETING_ID, body: testState.notesBody, updatedAt: testState.notesUpdatedAt };
                }
                if (route === 'meetings.results.summaryStatus') {
                  return { meetingId: MEETING_ID, enabled: false, reason: 'off' };
                }
                if (route === 'meetings.series.openItems') {
                  return { inSeries: false, previous: null, items: [] };
                }
                if (route === 'meetings.list') {
                  return [];
                }
                if (route === 'meetings.brief.facts') {
                  return testState.briefFacts ?? EMPTY_BRIEF;
                }
                if (route === 'meetings.brief.status') {
                  return { enabled: false, reason: 'off', estimate: null };
                }
                if (route === 'meetings.ask.status') {
                  return testState.askStatus ?? {};
                }
                if (route === 'meetings.liveStatus') {
                  return {
                    meetingId: MEETING_ID,
                    optedIn: true,
                    enabled: true,
                    state: 'running',
                    runId: null,
                    errorCode: null,
                    lines: [],
                    notesUpdatedAt: null,
                    assemble: { available: false, reason: 'no_pieces', pieces: 0, missing: [] },
                  };
                }
                if (route === 'crm.contacts.meetingFacts') {
                  return { targetKind: 'agenda', targetId: AGENDA_ID, wordsAllowed: true, contacts: [] };
                }
                if (route === 'meetings.briefDraft.list') {
                  return { drafts: [] };
                }
                if (route === 'ai.meter') {
                  return { aiOn: testState.aiOn, state: 'ok', resetAt: null, percent: null };
                }
                if (route === 'org.get') {
                  return { id: 'o1', name: 'Acme', slug: 'acme', role: 'owner', permissions: [], members: [] };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: { meetingId: string; body: string; basedOn?: string | null }) => {
            const route = path.join('.');
            if (route === 'meetings.liveStatus') {
              return {
                meetingId: MEETING_ID,
                optedIn: true,
                enabled: true,
                state: 'stopped',
                runId: null,
                errorCode: null,
                lines: [],
                notesUpdatedAt: null,
                assemble: { available: false, reason: 'no_pieces', pieces: 0, missing: [] },
              };
            }
            if (route === 'meetings.ask.ask') {
              testState.askCalls.push(input);
              return {
                state: 'none',
                errorCode: null,
                sentences: [],
                sources: [],
                hits: [],
                dropped: 0,
              };
            }
            if (route === 'meetings.results.notesSave') {
              testState.saveCalls.push(input);
              if (testState.saveHandler) return testState.saveHandler(input);
              if (testState.saveError) throw testState.saveError;
              testState.notesBody = input.body;
              testState.notesUpdatedAt = `2026-12-05T02:00:0${testState.saveCalls.length}.000Z`;
              return { meetingId: input.meetingId, saved: input.body !== '', updatedAt: testState.notesUpdatedAt };
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    uploadMeetingMedia: vi.fn(),
    sendLiveChunk: vi.fn(),
    assembleLivePieces: vi.fn(),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 binds input/change handlers cleanly on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingRecordPage, formatElapsedTimestamp, insertTimestampAtCursor } = await import('../src/routes/meeting-record.tsx');
const { MeetingNotes } = await import('../src/components/meeting-notes.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeTextarea(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('scratchpad pure timestamp helpers (#6547)', () => {
  it('formats elapsed recording milliseconds as [mm:ss] or [h:mm:ss]', () => {
    expect(formatElapsedTimestamp(0)).toBe('[00:00]');
    expect(formatElapsedTimestamp(-500)).toBe('[00:00]');
    expect(formatElapsedTimestamp(65_000)).toBe('[01:05]');
    expect(formatElapsedTimestamp(3_725_000)).toBe('[1:02:05]');
  });

  it('inserts timestamp at cursor/selection and enforces NOTES_BODY_MAX code points', () => {
    expect(insertTimestampAtCursor('', '[01:05]', 0, 0)).toEqual({ text: '[01:05] ', cursor: 8, exceeded: false });
    expect(insertTimestampAtCursor('Khách đồng ý', '[01:05]', 12, 12)).toEqual({
      text: 'Khách đồng ý [01:05] ',
      cursor: 21,
      exceeded: false,
    });
    expect(insertTimestampAtCursor('Dòng 1\n', '[01:05]', 7, 7)).toEqual({
      text: 'Dòng 1\n[01:05] ',
      cursor: 15,
      exceeded: false,
    });
    expect(insertTimestampAtCursor('alpha beta', '[01:05]', 6, 10)).toEqual({
      text: 'alpha [01:05] ',
      cursor: 14,
      exceeded: false,
    });
    const full = '😀'.repeat(NOTES_BODY_MAX - 2);
    expect(insertTimestampAtCursor(full, '[01:05]', full.length, full.length)).toEqual({
      text: full,
      cursor: full.length,
      exceeded: true,
    });
  });
});

describe('MeetingRecordPage live scratchpad & prep context (#6547)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.phase = 'recording';
    testState.meetingId = MEETING_ID;
    testState.liveNotes = false;
    testState.aiOn = false;
    testState.askStatus = null;
    testState.elapsedMs = 65_000;
    testState.search = {};
    testState.briefFacts = null;
    testState.notesBody = '';
    testState.notesUpdatedAt = null;
    testState.saveCalls = [];
    testState.saveError = null;
    testState.saveHandler = null;
    testState.askCalls = [];
    testState.stopCalls = 0;
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('shows scratchpad while recording/paused with meetingId, inserts + Mốc [mm:ss] at cursor, and saves via notesSave', async () => {
    const root = await mount(<MeetingRecordPage />, 'vi');
    const backLink = root.querySelector('a[href="/$slug/meetings"]');
    expect(backLink?.className).toContain('max-md:min-h-11');

    const pad = root.querySelector('[data-testid="record-scratchpad"]');
    expect(pad).not.toBeNull();

    const insertBtn = root.querySelector('[data-testid="scratchpad-insert-timestamp"]');
    expect(insertBtn).not.toBeNull();
    expect(insertBtn?.className).toContain('min-h-11');
    expect(insertBtn?.textContent).toContain('+ Mốc');

    const area = root.querySelector('[data-testid="scratchpad-textarea"]')!;
    const selectionSpy = vi.fn();
    Object.assign(area, { selectionStart: 9, selectionEnd: 9, setSelectionRange: selectionSpy });
    await act(async () => {
      typeTextarea(area, 'Chốt giá\n');
    });
    await act(async () => {
      clickNode(insertBtn!);
    });
    expect(area.value).toBe('Chốt giá\n[01:05] ');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(area);
    expect(selectionSpy).toHaveBeenCalledWith(17, 17);

    const saveBtn = root.querySelector('[data-testid="scratchpad-save"]')!;
    await act(async () => {
      clickNode(saveBtn);
    });
    await waitUntil(() => testState.saveCalls.length === 1, 'notesSave called');
    expect(testState.saveCalls[0]).toEqual({
      meetingId: MEETING_ID,
      body: 'Chốt giá\n[01:05]',
      basedOn: null,
    });
    await waitUntil(() => root.querySelector('[data-testid="scratchpad-saved"]') !== null, 'saved notice');
  });

  it('refuses text whose typed length is past the limit even when its composed form fits, since the autosave sends it as typed (#11608)', async () => {
    const root = await mount(<MeetingRecordPage />, 'en');
    const area = root.querySelector('[data-testid="scratchpad-textarea"]')!;
    await act(async () => {
      typeTextarea(area, '\u1ebf'.normalize('NFD').repeat(3000));
    });
    expect(root.textContent).toContain(catalog('en').meetings.record.scratchpad.limitReached.replace('{max}', '6000'));
    expect(root.textContent).not.toContain('9000');
  });

  it('flushes dirty scratchpad notes on Stop without interrupting stop()', async () => {
    const root = await mount(<MeetingRecordPage />, 'vi');
    const area = root.querySelector('[data-testid="scratchpad-textarea"]')!;
    await act(async () => {
      typeTextarea(area, 'Nhớ gửi hợp đồng');
    });
    const stopBtn = root.querySelectorAll('button').find((b) => b.textContent.includes('Dừng và tải lên'));
    expect(stopBtn).toBeDefined();
    await act(async () => {
      clickNode(stopBtn!);
    });
    await waitUntil(() => testState.saveCalls.length === 1, 'flush on stop');
    expect(testState.stopCalls).toBe(1);
    expect(testState.saveCalls[0]?.body).toBe('Nhớ gửi hợp đồng');
  });

  it('surfaces NOTES_STALE reload button cleanly without interrupting recording', async () => {
    testState.saveError = Object.assign(new Error('NOTES_STALE'), { code: 'NOTES_STALE' });
    const root = await mount(<MeetingRecordPage />, 'vi');
    const area = root.querySelector('[data-testid="scratchpad-textarea"]')!;
    await act(async () => {
      typeTextarea(area, 'Bản nháp cũ');
    });
    const saveBtn = root.querySelector('[data-testid="scratchpad-save"]')!;
    await act(async () => {
      clickNode(saveBtn);
    });
    await waitUntil(() => root.querySelector('[data-testid="scratchpad-reload-latest"]') !== null, 'NOTES_STALE reload button');
  });

  it('renders collapsible prep context collapsed by default when prefill is linked, and hides scratchpad when idle', async () => {
    testState.search = { agendaId: AGENDA_ID };
    const root = await mount(<MeetingRecordPage />, 'vi');
    const toggle = root.querySelector('[data-testid="record-prep-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent).toContain('Việc buổi trước & thông tin khách');

    await act(async () => {
      clickNode(toggle!);
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');

    await domHarness.teardownScopedDom();
    testState.phase = 'idle';
    testState.meetingId = null;
    const idleRoot = await mount(<MeetingRecordPage />, 'vi');
    expect(idleRoot.querySelector('[data-testid="record-scratchpad"]')).toBeNull();
    expect(idleRoot.querySelector('[data-testid="record-prep-context"]')).toBeNull();
  });

  it('mounts MeetingBrief with customer receivables in the non-agenda branch when recording for a linked customer', async () => {
    testState.search = { partyId: PARTY_ID };
    testState.briefFacts = {
      previous: null,
      decisions: [],
      items: [],
      customer: { partyId: PARTY_ID, name: 'Công ty Khách B' },
      deals: [],
      supplier: null,
      receivable: {
        partyId: PARTY_ID,
        openCount: 1,
        overdueCount: 1,
        openTotals: [{ currency: 'VND', amount: '12500000' }],
        overdueTotals: [{ currency: 'VND', amount: '12500000' }],
        omittedCurrencyCount: 0,
        oldestOverdueDate: '2026-10-15',
        lastPaidDate: null,
        recentInvoices: [
          {
            id: '00000000-0000-4000-8000-000000000650',
            number: 'BH-01',
            issuedOn: '2026-09-15',
            dueOn: '2026-10-15',
            total: '12500000',
            currency: 'VND',
            status: 'overdue',
          },
        ],
      },
      sign: null,
      empty: false,
    };
    const root = await mount(<MeetingRecordPage />, 'vi');
    const toggle = root.querySelector('[data-testid="record-prep-toggle"]');
    expect(toggle).not.toBeNull();
    await act(async () => {
      clickNode(toggle!);
    });
    await waitUntil(() => root.querySelector('[data-testid="brief-receivable"]') !== null, 'receivable brief in non-agenda recording');
    expect(root.querySelector('[data-testid="meeting-brief"]')?.textContent).toContain('BH-01');
  });

  it('clicks [mm:ss] and [hh:mm:ss] timestamps in MeetingNotes to call onSeek(seconds)', async () => {
    const onSeek = vi.fn();
    testState.notesBody = '[01:05] Khách hỏi giá\n[1:02:05] Chốt hạn ký';
    testState.notesUpdatedAt = '2026-12-05T02:00:00.000Z';
    const root = await mount(<MeetingNotes meetingId={MEETING_ID} onSeek={onSeek} />, 'vi');
    await waitUntil(() => root.querySelectorAll('[data-testid="notes-timestamp-seek"]').length === 2, 'timestamp seek buttons');
    const seekButtons = root.querySelectorAll('[data-testid="notes-timestamp-seek"]');
    await act(async () => {
      clickNode(seekButtons[0]!);
      clickNode(seekButtons[1]!);
    });
    expect(onSeek).toHaveBeenNthCalledWith(1, 65);
    expect(onSeek).toHaveBeenNthCalledWith(2, 3725);
  });

  it('stamps 1-tap Moment Bookmarks, updates bookmark badge, and mounts MeetingLive (when liveNotes is on) + MeetingLiveAsk during recording (#12364)', async () => {
    testState.liveNotes = true;
    testState.askStatus = { enabled: true, reason: null, estimate: null };
    const root = await mount(<MeetingRecordPage />, 'vi');

    await waitUntil(() => root.querySelector('[data-testid="meeting-live-ask"]') !== null, 'MeetingLiveAsk mounted');
    expect(root.querySelector('[data-testid="live-ask-mode-badge"]')?.textContent).toBe('Trực tiếp + Ghi chú');
    await waitUntil(() => root.querySelector('[data-testid="live-pane"]') !== null, 'MeetingLive mounted when liveNotes=true');

    await act(async () => {
      clickNode(root.querySelector('[data-testid="scratchpad-tag-important"]')!);
    });
    await act(async () => {
      clickNode(root.querySelector('[data-testid="scratchpad-tag-pricing"]')!);
    });
    const area = root.querySelector('[data-testid="scratchpad-textarea"]')!;
    expect(area.value).toBe('[01:05] [Quan trọng] \n[01:05] [Giá/Chốt] ');
    expect(root.querySelector('[data-testid="scratchpad-bookmark-count"]')?.textContent).toBe('2 mốc đánh dấu');

    await act(async () => {
      clickNode(root.querySelector('[data-testid="scratchpad-save"]')!);
    });
    await waitUntil(() => testState.saveCalls.length === 1, 'moment bookmarks saved');
    expect(testState.saveCalls[0]?.body).toBe('[01:05] [Quan trọng] \n[01:05] [Giá/Chốt]');
  });

  it('serializes autosave + edit + Live Ask flush without overlapping notesSave calls or false NOTES_STALE (#12364)', async () => {
    testState.aiOn = true;
    testState.askStatus = { enabled: true, reason: null, estimate: null };
    let inFlight = 0;
    let maxInFlight = 0;
    let serverStamp: string | null = null;
    const resolvers: Array<() => void> = [];
    testState.saveHandler = async (input) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if ((input.basedOn ?? null) !== serverStamp) {
        inFlight -= 1;
        throw Object.assign(new Error('NOTES_STALE'), { code: 'NOTES_STALE' });
      }
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      inFlight -= 1;
      serverStamp = `2026-12-05T02:00:0${testState.saveCalls.length}.000Z`;
      testState.notesBody = input.body;
      testState.notesUpdatedAt = serverStamp;
      return { meetingId: input.meetingId, saved: input.body !== '', updatedAt: serverStamp };
    };

    const root = await mount(<MeetingRecordPage />, 'vi');
    await waitUntil(() => root.querySelector('[data-testid="meeting-live-ask"]') !== null, 'LiveAsk mounted');
    const area = root.querySelector('[data-testid="scratchpad-textarea"]')!;

    // 1. Start autosave A via Save button (in flight).
    await act(async () => {
      typeTextarea(area, 'Bản A');
    });
    await act(async () => {
      clickNode(root.querySelector('[data-testid="scratchpad-save"]')!);
    });
    expect(testState.saveCalls).toHaveLength(1);

    // 2. Edit B while A is in flight, blur (queues autosave), and immediately click Ask chip.
    await act(async () => {
      typeTextarea(area, 'Bản B mới nhất');
      area.dispatchEvent({ type: 'blur', bubbles: true, cancelable: true });
      clickNode(root.querySelector('[data-testid="live-ask-chip-summary"]')!);
    });
    // Still only 1 save in flight; Ask waits for flush.
    expect(testState.saveCalls).toHaveLength(1);
    expect(testState.askCalls).toHaveLength(0);

    // 3. Resolve save A -> flush sends B chained on A's stamp (never overlapping).
    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
    });
    await waitUntil(() => testState.saveCalls.length === 2, 'chained flush save B started');
    expect(testState.saveCalls[1]).toEqual({
      meetingId: MEETING_ID,
      body: 'Bản B mới nhất',
      basedOn: '2026-12-05T02:00:01.000Z',
    });
    expect(testState.askCalls).toHaveLength(0);

    // 4. Resolve save B -> Ask runs with final text persisted and zero NOTES_STALE.
    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
    });
    await waitUntil(() => testState.askCalls.length === 1, 'Ask executed after serialized flush');
    expect(maxInFlight).toBe(1);
    expect(testState.saveCalls).toHaveLength(2);
    expect(testState.notesBody).toBe('Bản B mới nhất');
    expect(root.querySelector('[data-testid="scratchpad-reload-latest"]')).toBeNull();
    expect(root.querySelector('[data-testid="live-ask-unsaved-warning"]')).toBeNull();
  });

  it('serializes in-flight Live Ask flush + edit + Stop flush so final text persists with zero NOTES_STALE (#12364)', async () => {
    testState.aiOn = true;
    testState.askStatus = { enabled: true, reason: null, estimate: null };
    let inFlight = 0;
    let maxInFlight = 0;
    let serverStamp: string | null = null;
    const resolvers: Array<() => void> = [];
    testState.saveHandler = async (input) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if ((input.basedOn ?? null) !== serverStamp) {
        inFlight -= 1;
        throw Object.assign(new Error('NOTES_STALE'), { code: 'NOTES_STALE' });
      }
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      inFlight -= 1;
      serverStamp = `2026-12-05T02:01:0${testState.saveCalls.length}.000Z`;
      testState.notesBody = input.body;
      testState.notesUpdatedAt = serverStamp;
      return { meetingId: input.meetingId, saved: input.body !== '', updatedAt: serverStamp };
    };

    const root = await mount(<MeetingRecordPage />, 'vi');
    await waitUntil(() => root.querySelector('[data-testid="meeting-live-ask"]') !== null, 'LiveAsk mounted');
    const area = root.querySelector('[data-testid="scratchpad-textarea"]')!;

    // 1. Type B and click Ask -> starts flush 1 (in flight).
    await act(async () => {
      typeTextarea(area, 'Ghi chú B');
    });
    await act(async () => {
      clickNode(root.querySelector('[data-testid="live-ask-chip-summary"]')!);
    });
    await waitUntil(() => testState.saveCalls.length === 1, 'flush 1 started');

    // 2. Edit C while flush 1 is in flight, then click Stop (triggers flush 2).
    await act(async () => {
      typeTextarea(area, 'Ghi chú C cuối cùng');
    });
    const stopBtn = root.querySelectorAll('button').find((b) => b.textContent.includes('Dừng và tải lên'))!;
    await act(async () => {
      clickNode(stopBtn);
    });
    expect(testState.stopCalls).toBe(1);
    expect(testState.saveCalls).toHaveLength(1);

    // 3. Resolve flush 1 -> flush 2 sends C with flush 1's stamp.
    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
    });
    await waitUntil(() => testState.saveCalls.length === 2, 'flush 2 started after flush 1');
    expect(testState.saveCalls[1]).toEqual({
      meetingId: MEETING_ID,
      body: 'Ghi chú C cuối cùng',
      basedOn: '2026-12-05T02:01:01.000Z',
    });

    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
    });
    await waitUntil(() => testState.notesBody === 'Ghi chú C cuối cùng', 'final text C persisted');
    expect(maxInFlight).toBe(1);
    expect(root.querySelector('[data-testid="scratchpad-reload-latest"]')).toBeNull();
  });
});
