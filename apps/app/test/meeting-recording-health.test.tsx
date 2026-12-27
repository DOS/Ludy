// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for Initiative 4F-1 (#12632) on /$slug/meetings/record:
// 1. Pre-record mic check & optional device selector (explicit click only, zero leaks on stop/start/mode/org/unmount).
// 2. Collapsible Chrome tab-audio & online-call troubleshooting disclosure linking to /$slug/settings/security.
// 3. Live audio level meter & silence (>= 15s) / muted-mic watchdog during active recording (pause resets timer, graceful degradation).
// 4. Upgraded IndexedDB interrupted-recording recovery card with reason/kind badges, timestamps, count badge, and single-flight Upload all.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cloneElement, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecordingMeta } from '@ludy/meeting-recorder';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { setActiveRecordingAudioStream } from '../src/lib/meeting-recording-health.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000012632';

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function createDeferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  slug: 'org-a',
  phase: 'idle' as 'idle' | 'starting' | 'recording' | 'paused' | 'uploading',
  meetingId: null as string | null,
  consentPolicy: 'standard' as 'standard' | 'strict',
  startCalls: [] as Array<Record<string, unknown>>,
  uploadCalls: [] as Array<{ metaId: string; skipNavigate?: boolean | undefined }>,
  uploadImpl: null as null | ((meta: RecordingMeta) => Promise<boolean>),
  recoverable: [] as RecordingMeta[],
  createCalls: 0,
  putCalls: 0,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: state.slug }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: unknown;
      to?: string;
      params?: Record<string, string>;
    }) => {
      let href = to ?? '';
      if (params) {
        for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, v);
      }
      return h('a', { href, ...(rest as object) }, children as never);
    },
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings'], aiEnabled: false }),
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({
    render,
    children,
    onConfirm,
  }: {
    render?: ReactElement<{ children?: ReactNode }>;
    children?: ReactNode;
    onConfirm: () => void;
  }) => (
    <span>
      {render ? cloneElement(render, {}, children) : null}
      <button type="button" data-testid="mock-confirm-accept" onClick={onConfirm}>
        confirm
      </button>
    </span>
  ),
}));

vi.mock('../src/lib/recording-controller.ts', () => {
  let cached = {
    phase: state.phase,
    error: null as string | null,
    busyId: null as string | null,
    withVideo: false,
    liveNotes: false,
    slug: state.slug as string | null,
    meetingId: state.meetingId,
    stream: null as MediaStream | null,
  };
  return {
    getRecorderSnapshot: () => {
      if (cached.phase !== state.phase || cached.meetingId !== state.meetingId || cached.slug !== state.slug) {
        cached = {
          phase: state.phase,
          error: null,
          busyId: null,
          withVideo: false,
          liveNotes: false,
          slug: state.slug,
          meetingId: state.meetingId,
          stream: null,
        };
      }
      return cached;
    },
    subscribeRecorder: () => () => undefined,
    recorderElapsedMs: () => 25_000,
    isOwnRecording: () => true,
    clearRecorderError: vi.fn(),
    startRecording: vi.fn(async (input: Record<string, unknown>) => {
      state.startCalls.push(input);
    }),
    pauseOrResume: vi.fn(),
    stop: vi.fn(),
    uploadRecording: vi.fn(
      async (
        _store: unknown,
        _slug: string,
        meta: RecordingMeta,
        _partial?: boolean,
        _justStopped?: boolean,
        options?: { skipNavigate?: boolean },
      ) => {
        state.uploadCalls.push({ metaId: meta.id, skipNavigate: options?.skipNavigate });
        if (state.uploadImpl) return state.uploadImpl(meta);
        state.recoverable = state.recoverable.filter((item) => item.id !== meta.id);
        return true;
      },
    ),
  };
});

vi.mock('@ludy/meeting-recorder', async (importOriginal) => {
  const original = await importOriginal<typeof import('@ludy/meeting-recorder')>();
  return {
    ...original,
    createIndexedDbChunkStore: () => ({
      put: async () => {
        state.putCalls += 1;
      },
      append: async () => undefined,
      list: async () => [...state.recoverable],
      chunks: async () => [],
      remove: async (id: string) => {
        state.recoverable = state.recoverable.filter((item) => item.id !== id);
      },
    }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'meetingPlatform.recordings') return [];
                if (route === 'meetings.consentPolicy.get') return { policy: state.consentPolicy };
                if (route === 'me.get') return { userId: 'u1' };
                if (route === 'org.get') return { id: 'o1', name: 'Org', slug: state.slug, role: 'owner', permissions: [], members: [] };
                if (route === 'meetings.agenda.list') return { enabled: true, events: [] };
                if (route === 'meetings.results.notesGet') return { meetingId: MEETING_ID, body: '', updatedAt: null };
                if (route === 'meetings.series.openItems') return { inSeries: false, previous: null, items: [] };
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async () => {
            if (path.join('.') === 'meetings.create') state.createCalls += 1;
            return { meetingId: MEETING_ID };
          };
        }
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    uploadMeetingMedia: vi.fn(),
    assembleLivePieces: vi.fn(),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingRecordPage } = await import('../src/routes/meeting-record.tsx');
const { MeetingLiveAudioWatchdog } = await import('../src/components/meeting-recording-health.tsx');
const { setOrgModules } = await import('../src/lib/org-modules.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInto(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function changeSelect(node: FakeDomNode, value: string): void {
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('missing node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(turns = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) await Promise.resolve();
  });
}

function makeFakeTrack(opts: { muted?: boolean; enabled?: boolean; readyState?: 'live' | 'ended' } = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const track = {
    kind: 'audio',
    muted: opts.muted ?? false,
    enabled: opts.enabled ?? true,
    readyState: opts.readyState ?? 'live',
    stopped: false,
    stop() {
      this.stopped = true;
      this.readyState = 'ended';
    },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    emit(type: string) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
  return track;
}

function makeFakeStream(track = makeFakeTrack()) {
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

function createFakeAudioContextClass(getSampleValue: () => number, initialState: AudioContextState = 'running') {
  const instances: Array<{ closed: boolean; disconnected: boolean }> = [];
  class FakeAudioContext {
    state: AudioContextState = initialState;
    record = { closed: false, disconnected: false };
    constructor() {
      instances.push(this.record);
    }
    resume() {
      return Promise.resolve();
    }
    createMediaStreamSource() {
      return {
        connect: () => undefined,
        disconnect: () => {
          this.record.disconnected = true;
        },
      };
    }
    createAnalyser() {
      return {
        fftSize: 256,
        getFloatTimeDomainData: (arr: Float32Array) => {
          arr.fill(getSampleValue());
        },
        disconnect: () => undefined,
      };
    }
    close() {
      this.record.closed = true;
      return Promise.resolve();
    }
  }
  return { FakeAudioContext, instances };
}

describe('MeetingRecordPage audio health, tab helper & recovery (#12632)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.slug = 'org-a';
    state.phase = 'idle';
    state.meetingId = null;
    state.consentPolicy = 'standard';
    state.startCalls = [];
    state.uploadCalls = [];
    state.uploadImpl = null;
    state.recoverable = [];
    state.createCalls = 0;
    state.putCalls = 0;
    setActiveRecordingAudioStream(null);
    setActiveLocale('vi');
    setOrgModules(['kernel', 'meetings']);
    vi.stubGlobal('indexedDB', {});
    vi.stubGlobal('MediaRecorder', class { static isTypeSupported = () => true; });
  });

  afterEach(async () => {
    setActiveRecordingAudioStream(null);
    await domHarness.teardownScopedDom();
    setOrgModules(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function mountPage(locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const tree = () => (
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          <MeetingRecordPage />
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(tree());
    });
    await flushAsync();
    return {
      container,
      rerender: async () => {
        await act(async () => {
          root.render(tree());
        });
        await flushAsync();
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
      },
    };
  }

  it('never auto-calls getUserMedia on mount, runs mic probe on click with device selector, and releases probe cleanly on start/mode/org/unmount', async () => {
    const tracks: Array<ReturnType<typeof makeFakeTrack>> = [];
    const getUserMedia = vi.fn(async () => {
      const { stream, track } = makeFakeStream();
      tracks.push(track);
      return stream;
    });
    const enumerateDevices = vi.fn(async () => [
      { kind: 'audioinput', deviceId: 'mic-1', label: 'MacBook Pro Mic' },
      { kind: 'audioinput', deviceId: 'mic-2', label: 'AirPods Pro' },
      { kind: 'videoinput', deviceId: 'cam-1', label: 'FaceTime HD' },
    ]);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices } });
    const { FakeAudioContext, instances } = createFakeAudioContextClass(() => 0.15);
    vi.stubGlobal('AudioContext', FakeAudioContext);

    const { container, rerender, unmount } = await mountPage('vi');

    // Never auto-calls getUserMedia or enumerateDevices on mount.
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(enumerateDevices).not.toHaveBeenCalled();

    // Explicit click starts probe stream, meter, and device selector.
    const toggle = container.querySelector('[data-testid="record-mic-check-toggle"]')!;
    expect(toggle.getAttribute('class') ?? '').toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(toggle);
    });
    await flushAsync();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(enumerateDevices).toHaveBeenCalledTimes(1);
    expect(state.createCalls).toBe(0);
    expect(state.putCalls).toBe(0);

    const meter = container.querySelector('[data-testid="record-mic-check-meter"]')!;
    expect(meter.getAttribute('role')).toBe('meter');
    expect(meter.getAttribute('aria-valuemin')).toBe('0');
    expect(meter.getAttribute('aria-valuemax')).toBe('100');
    expect(Number(meter.getAttribute('aria-valuenow'))).toBeGreaterThan(0);

    // Selecting a device restarts probe with the chosen device and stops the previous stream.
    const select = container.querySelector('[data-testid="record-mic-device-select"]')!;
    await act(async () => {
      changeSelect(select, 'mic-2');
    });
    await flushAsync();
    expect(tracks[0]!.stopped).toBe(true);
    expect(instances[0]!.closed).toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(2);

    // Switching to Upload mode deterministically releases the probe stream and AudioContext.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-mode-upload"]'));
    });
    await flushAsync();
    expect(tracks[1]!.stopped).toBe(true);
    expect(instances[1]!.closed).toBe(true);

    // Switch back to Live, start probe again, enter title, click Start Recording -> probe stops before startRecording receives audioDeviceId.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-mode-live"]'));
    });
    await flushAsync();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-mic-check-toggle"]'));
    });
    await flushAsync();
    expect(tracks[2]!.stopped).toBe(false);

    // Consent gate / title still blocks Start until title is filled.
    const startBtn = () => container.querySelectorAll('button').find((b) => b.textContent.includes('Bắt đầu ghi'))!;
    expect(startBtn().disabled).toBe(true);
    await act(async () => {
      typeInto(container.querySelector('#record-title')!, 'Họp chốt kế hoạch');
    });
    expect(startBtn().disabled).toBe(false);

    await act(async () => {
      clickNode(startBtn());
    });
    await flushAsync();
    expect(tracks[2]!.stopped).toBe(true);
    expect(instances[2]!.closed).toBe(true);
    expect(state.startCalls).toHaveLength(1);
    expect(state.startCalls[0]).toMatchObject({
      title: 'Họp chốt kế hoạch',
      audioDeviceId: 'mic-2',
    });

    // Org switch also releases any active probe cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-mic-check-toggle"]'));
    });
    await flushAsync();
    expect(tracks[3]!.stopped).toBe(false);
    state.slug = 'org-b';
    await rerender();
    expect(tracks[3]!.stopped).toBe(true);
    expect(instances[3]!.closed).toBe(true);

    // Unmount also releases any active probe cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-mic-check-toggle"]'));
    });
    await flushAsync();
    expect(tracks[4]!.stopped).toBe(false);
    await unmount();
    expect(tracks[4]!.stopped).toBe(true);
    expect(instances[4]!.closed).toBe(true);
  });

  it('renders collapsible Chrome tab-audio troubleshooting disclosure with direct link to /$slug/settings/security and 3-step checklist', async () => {
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn() } });
    const { container } = await mountPage('vi');

    const toggle = container.querySelector('[data-testid="record-tab-audio-helper-toggle"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="record-tab-audio-helper-content"]')).toBeNull();

    await act(async () => {
      clickNode(toggle);
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const content = container.querySelector('[data-testid="record-tab-audio-helper-content"]')!;
    expect(content.textContent).toContain('Google Meet');
    expect(content.textContent).toContain('Ludy Chrome Extension');
    expect(content.textContent).toContain('Ludy Desktop');

    const link = container.querySelector('[data-testid="record-tab-audio-security-link"]')!;
    expect(link.getAttribute('href')).toBe('/org-a/settings/security');
    expect(content.querySelectorAll('li')).toHaveLength(3);
  });

  it('shows live audio meter and dismissible silence (>=15s) / muted warnings, resets timer on pause, and degrades gracefully without AudioContext', async () => {
    vi.useFakeTimers();
    let sampleAmplitude = 0;
    const { FakeAudioContext, instances } = createFakeAudioContextClass(() => sampleAmplitude);
    const { stream, track } = makeFakeStream();

    vi.stubGlobal('AudioContext', FakeAudioContext);
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderWatchdog = async (phase: 'recording' | 'paused', activeStream: MediaStream | null = stream) => {
      await act(async () => {
        root.render(
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <MeetingLiveAudioWatchdog phase={phase} stream={activeStream} pollIntervalMs={500} />
          </IntlProvider>,
        );
      });
    };

    await renderWatchdog('recording');
    const meter = container.querySelector('[data-testid="live-audio-meter"]')!;
    expect(meter.getAttribute('role')).toBe('meter');
    expect(meter.getAttribute('aria-valuemin')).toBe('0');
    expect(meter.getAttribute('aria-valuemax')).toBe('100');

    // 10s silence: no warning yet.
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(container.querySelector('[data-testid="live-audio-warning"]')).toBeNull();

    // Pause resets silence timer cleanly.
    await renderWatchdog('paused');
    expect(instances[0]!.closed).toBe(true);
    expect(track.stopped).toBe(false); // Watchdog never stops the active recording's tracks.

    // Resume recording: 10s silence still does not trigger because timer was reset.
    await renderWatchdog('recording');
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(container.querySelector('[data-testid="live-audio-warning"]')).toBeNull();

    // Reach 15s consecutive silence -> dismissible status warning appears.
    await act(async () => {
      vi.advanceTimersByTime(5_500);
    });
    const warning = container.querySelector('[data-testid="live-audio-warning"]')!;
    expect(warning.getAttribute('role')).toBe('status');
    expect(warning.getAttribute('aria-live')).toBe('polite');
    expect(warning.getAttribute('data-warning-kind')).toBe('silent');

    // Dismiss hides banner cleanly without stopping recording.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="live-audio-warning-dismiss"]'));
    });
    expect(container.querySelector('[data-testid="live-audio-warning"]')).toBeNull();

    // Voice returns -> meter rises.
    sampleAmplitude = 0.2;
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(Number(container.querySelector('[data-testid="live-audio-meter"]')!.getAttribute('aria-valuenow'))).toBeGreaterThan(20);

    // Suspended AudioContext returns null RMS and never triggers a false 15s silence warning.
    const { FakeAudioContext: SuspendedAudioContext } = createFakeAudioContextClass(() => 0, 'suspended');
    vi.stubGlobal('AudioContext', SuspendedAudioContext);
    const liveWhileSuspended = makeFakeStream();
    await renderWatchdog('recording', liveWhileSuspended.stream);
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(container.querySelector('[data-testid="live-audio-warning"]')).toBeNull();

    // Graceful degradation when AudioContext is unavailable: muted track still triggers muted warning.
    vi.stubGlobal('AudioContext', undefined);
    const muted = makeFakeStream(makeFakeTrack({ muted: true }));
    await renderWatchdog('recording', muted.stream);
    const mutedWarning = container.querySelector('[data-testid="live-audio-warning"]')!;
    expect(mutedWarning.getAttribute('data-warning-kind')).toBe('muted');
  });

  it('renders upgraded recoverable recording badges, timestamps, count badge, and single-flight Upload all', async () => {
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn() } });
    const startedAt = Date.UTC(2026, 11, 20, 8, 15, 0);
    state.recoverable = [
      {
        id: 'rec-1',
        scope: 'org-a:u1',
        meetingId: 'm-1',
        title: 'Họp giao ban',
        kind: 'audio',
        mimeType: 'audio/webm',
        startedAt,
        elapsedMs: 90_000,
        chunkCount: 18,
        updatedAt: 0,
        stopped: 'mic_lost',
      },
      {
        id: 'rec-2',
        scope: 'org-a:u1',
        meetingId: 'm-2',
        title: 'Demo khách hàng',
        kind: 'video',
        mimeType: 'video/webm',
        startedAt: startedAt + 3_600_000,
        elapsedMs: 180_000,
        chunkCount: 36,
        updatedAt: 0,
        stopped: 'storage_full',
      },
    ];

    const firstUpload = createDeferred<boolean>();
    let callIndex = 0;
    state.uploadImpl = async (meta) => {
      callIndex += 1;
      if (callIndex === 1) {
        const ok = await firstUpload.promise;
        if (ok) state.recoverable = state.recoverable.filter((item) => item.id !== meta.id);
        return ok;
      }
      state.recoverable = state.recoverable.filter((item) => item.id !== meta.id);
      return true;
    };

    const { container } = await mountPage('vi');
    expect(container.querySelector('[data-testid="record-recover-count"]')!.textContent).toContain('2 bản ghi');
    expect(container.querySelector('[data-testid="record-recover-reason-rec-1"]')!.textContent).toBe('Mất micro');
    expect(container.querySelector('[data-testid="record-recover-kind-rec-1"]')!.textContent).toBe('Âm thanh');
    expect(container.querySelector('[data-testid="record-recover-time-rec-1"]')!.textContent).toContain('Ghi lúc');
    expect(container.querySelector('[data-testid="record-recover-reason-rec-2"]')!.textContent).toBe('Bộ nhớ đầy');
    expect(container.querySelector('[data-testid="record-recover-kind-rec-2"]')!.textContent).toBe('Video');

    const uploadAllBtn = container.querySelector('[data-testid="record-recover-upload-all"]')!;
    expect(uploadAllBtn.textContent).toContain('Tải lên tất cả');

    // Rapid double-click starts only ONE single-flight sequential batch.
    await act(async () => {
      clickNode(uploadAllBtn);
      clickNode(uploadAllBtn);
    });
    expect(state.uploadCalls).toEqual([{ metaId: 'rec-1', skipNavigate: true }]);
    expect(uploadAllBtn.disabled).toBe(true);

    // Resolve first upload -> second upload runs sequentially and clears the list.
    firstUpload.resolve(true);
    await flushAsync(16);
    expect(state.uploadCalls).toEqual([
      { metaId: 'rec-1', skipNavigate: true },
      { metaId: 'rec-2', skipNavigate: true },
    ]);
    expect(container.querySelector('[data-testid="record-recoverable-card"]')).toBeNull();
  });
});
