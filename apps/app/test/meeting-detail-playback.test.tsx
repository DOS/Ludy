// SPDX-License-Identifier: AGPL-3.0-only
// Meeting Detail playback lifecycle & race guards (#9958): abort /audio on meeting switch/unmount,
// guard loadVideo() so stale meetings never hijack the next meeting's video player, and clear videoError on recovery.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingDetail } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A_ID = '00000000-0000-4000-8000-0000000000a1';
const MEETING_B_ID = '00000000-0000-4000-8000-0000000000b2';
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  meetingId: '00000000-0000-4000-8000-0000000000a1',
  apiFetchMock: vi.fn(),
  fetchVideoTicketMock: vi.fn(),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:3000',
  apiUrl: (path: string, origin = '') => `${origin}${path}`,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined && Object.keys(opts.input as object).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => new Promise(() => undefined),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    apiFetch: (...args: unknown[]) => state.apiFetchMock(...args),
    fetchVideoTicket: (...args: unknown[]) => state.fetchVideoTicketMock(...args),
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

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'] }) }));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
    money: (amount: string, currency = 'VND') => `${amount} ${currency}`,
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

const { MeetingDetailPage } = await import('../src/routes/meeting-detail.tsx');

const makeMeetingDetail = (id: string, over: Partial<MeetingDetail> = {}): MeetingDetail => ({
  id,
  title: `Cuộc họp ${id.slice(-2)}`,
  language: 'vi',
  visibility: 'org',
  status: 'ready',
  recorderUserId: RECORDER_ID,
  startedAt: '2026-12-01T02:00:00.000Z',
  endedAt: '2026-12-01T02:30:00.000Z',
  lengthSeconds: 1800,
  keepVideo: true,
  liveNotes: false,
  summaryTemplate: 'general',
  place: null,
  audioRetentionDate: '2027-01-01',
  textRetentionDate: null,
  hasAudio: true,
  hasVideo: true,
  hasTranscript: false,
  platform: 'meet',
  readersCount: 2,
  createdAt: '2026-12-01T02:00:00.000Z',
  updatedAt: '2026-12-01T02:30:00.000Z',
  consentMethod: 'told_at_start',
  consentConfirmedBy: RECORDER_ID,
  consentConfirmedAt: '2026-12-01T01:59:00.000Z',
  consentNoticeVersion: 'v1',
  recordingStopReason: null,
  platformTranscriptCut: false,
  readers: [],
  videoRetentionDate: '2027-01-01',
  isRecorder: false,
  minutesTemplate: null,
  ...over,
});

function seedMeeting(meeting: MeetingDetail): void {
  state.client.setQueryData(['meetings', 'get', { meetingId: meeting.id }], meeting);
  state.client.setQueryData(['org', 'get'], {
    role: 'member',
    name: 'Acme',
    members: [{ userId: RECORDER_ID, displayName: 'Lan', email: 'lan@example.com', role: 'member' }],
  });
  state.client.setQueryData(['meetings', 'links', 'list', { meetingId: meeting.id }], []);
  state.client.setQueryData(['meetings', 'transcript', 'get', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    stage: 'published',
    segments: [],
  });
  state.client.setQueryData(['meetings', 'transcript', 'status', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    enabled: false,
    state: 'none',
    runId: null,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'transcript', 'redactCandidates', { meetingId: meeting.id }], { candidates: [], truncated: false });
  state.client.setQueryData(['meetings', 'highlight', 'list', { meetingId: meeting.id }], { meetingId: meeting.id, highlights: [] });
  state.client.setQueryData(['meetings', 'translation', 'transcriptStatus', { meetingId: meeting.id }], {
    enabled: false,
    state: 'none',
    to: 'en',
    done: 0,
    total: 0,
    remaining: 0,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'translation', 'transcriptGet', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    to: 'en',
    parts: [],
  });
  state.client.setQueryData(['meetings', 'results', 'chaptersGet', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    draft: [],
    published: [],
  });
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

describe('MeetingDetailPage playback lifecycle & cross-meeting race guards (#9958)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.meetingId = MEETING_A_ID;
    state.apiFetchMock.mockReset();
    state.fetchVideoTicketMock.mockReset();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('aborts /audio and never calls fetchVideoTicket or hijacks the next meeting video player on meeting switch', async () => {
    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedCreateObjectURL = URL.createObjectURL;
    const savedRevokeObjectURL = URL.revokeObjectURL;
    const createObjectUrlSpy = vi.fn(() => 'blob:mock-audio');
    const revokeObjectUrlSpy = vi.fn();
    (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
      pathname: `/acme/meetings/${MEETING_A_ID}`,
      search: '',
      hash: '',
    };
    URL.createObjectURL = createObjectUrlSpy;
    URL.revokeObjectURL = revokeObjectUrlSpy;

    seedMeeting(makeMeetingDetail(MEETING_A_ID, { hasAudio: true, hasVideo: true }));
    seedMeeting(makeMeetingDetail(MEETING_B_ID, { hasAudio: false, hasVideo: true }));

    let capturedSignal: AbortSignal | undefined;
    let resolveAudioA: ((value: { blob: () => Promise<Blob> }) => void) | null = null;
    state.apiFetchMock.mockImplementation((_path: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise((resolve) => {
        resolveAudioA = resolve;
      });
    });
    state.fetchVideoTicketMock.mockImplementation(async (meetingId: string) => ({
      ticket: `ticket-${meetingId}`,
      expiresInSeconds: 600,
    }));

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const renderPage = async () => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale="vi" messages={catalog('vi')}>
                <MeetingDetailPage />
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      };

      await renderPage();
      expect(state.apiFetchMock).toHaveBeenCalledTimes(1);
      expect(state.apiFetchMock.mock.calls[0]?.[0]).toBe(`/api/meetings/${MEETING_A_ID}/audio`);
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);
      expect(state.fetchVideoTicketMock).not.toHaveBeenCalled();

      // Switch to Meeting B before Meeting A's /audio finishes.
      state.meetingId = MEETING_B_ID;
      await renderPage();
      await flushMicrotasks();

      expect(capturedSignal?.aborted).toBe(true);
      expect(state.fetchVideoTicketMock).toHaveBeenCalledTimes(1);
      expect(state.fetchVideoTicketMock).toHaveBeenCalledWith(MEETING_B_ID);

      const videoAfterSwitch = container.querySelector('video');
      expect(videoAfterSwitch?.getAttribute('src')).toBe(
        `/api/meetings/${MEETING_B_ID}/video/stream?ticket=ticket-${MEETING_B_ID}`,
      );

      // Even if Meeting A's in-flight /audio promise resolves late, it must NOT call fetchVideoTicket for A or clobber B.
      resolveAudioA!({ blob: async () => new Blob(['late-audio'], { type: 'audio/webm' }) });
      await flushMicrotasks();

      expect(createObjectUrlSpy).not.toHaveBeenCalled();
      expect(state.fetchVideoTicketMock).toHaveBeenCalledTimes(1);
      expect(state.fetchVideoTicketMock).not.toHaveBeenCalledWith(MEETING_A_ID);
      expect(container.querySelector('video')?.getAttribute('src')).toBe(
        `/api/meetings/${MEETING_B_ID}/video/stream?ticket=ticket-${MEETING_B_ID}`,
      );
    } finally {
      URL.createObjectURL = savedCreateObjectURL;
      URL.revokeObjectURL = savedRevokeObjectURL;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('aborts /audio and skips fetchVideoTicket when unmounted before /audio settles', async () => {
    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedCreateObjectURL = URL.createObjectURL;
    const savedRevokeObjectURL = URL.revokeObjectURL;
    const createObjectUrlSpy = vi.fn(() => 'blob:mock-audio');
    (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
      pathname: `/acme/meetings/${MEETING_A_ID}`,
      search: '',
      hash: '',
    };
    URL.createObjectURL = createObjectUrlSpy;
    URL.revokeObjectURL = () => undefined;

    seedMeeting(makeMeetingDetail(MEETING_A_ID, { hasAudio: true, hasVideo: true }));

    let capturedSignal: AbortSignal | undefined;
    let resolveAudioA: ((value: { blob: () => Promise<Blob> }) => void) | null = null;
    state.apiFetchMock.mockImplementation((_path: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise((resolve) => {
        resolveAudioA = resolve;
      });
    });

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingDetailPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      expect(capturedSignal?.aborted).toBe(false);

      await act(async () => {
        root.unmount();
      });
      domHarness.setMountedRoot(null);

      expect(capturedSignal?.aborted).toBe(true);

      resolveAudioA!({ blob: async () => new Blob(['late-audio'], { type: 'audio/webm' }) });
      await flushMicrotasks();

      expect(createObjectUrlSpy).not.toHaveBeenCalled();
      expect(state.fetchVideoTicketMock).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = savedCreateObjectURL;
      URL.revokeObjectURL = savedRevokeObjectURL;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('clears videoError when onLoadedMetadata fires after playback recovers', async () => {
    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedCreateObjectURL = URL.createObjectURL;
    const savedRevokeObjectURL = URL.revokeObjectURL;
    (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
      pathname: `/acme/meetings/${MEETING_B_ID}`,
      search: '',
      hash: '',
    };
    URL.createObjectURL = () => 'blob:mock-audio';
    URL.revokeObjectURL = () => undefined;

    seedMeeting(makeMeetingDetail(MEETING_B_ID, { hasAudio: false, hasVideo: true }));

    let ticketAttempt = 0;
    state.fetchVideoTicketMock.mockImplementation(async () => {
      ticketAttempt += 1;
      if (ticketAttempt === 1) {
        return { ticket: 'ticket-initial', expiresInSeconds: 600 };
      }
      throw new Error('Temporary stream error');
    });

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      state.meetingId = MEETING_B_ID;
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingDetailPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();

      const videoNode = container.querySelector('video');
      expect(videoNode).not.toBeNull();
      expect(container.textContent).not.toContain('Temporary stream error');

      // Trigger media error -> refresh fails -> videoError displays.
      await act(async () => {
        videoNode!.dispatchEvent({ type: 'error', bubbles: false });
      });
      await flushMicrotasks();
      expect(container.textContent).toContain('Temporary stream error');

      // Recovery: loadedmetadata clears stale videoError.
      await act(async () => {
        videoNode!.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });
      expect(container.textContent).not.toContain('Temporary stream error');
    } finally {
      URL.createObjectURL = savedCreateObjectURL;
      URL.revokeObjectURL = savedRevokeObjectURL;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});
