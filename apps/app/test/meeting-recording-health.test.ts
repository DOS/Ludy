// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure audio-health helpers, watchdog state machine, device constraint fallback,
// recoverable recording classification, and recording-controller active audio stream / device fallback (#12632).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';
import {
  DEFAULT_AUDIO_CONSTRAINTS,
  SILENCE_WARNING_THRESHOLD_MS,
  buildAudioTrackConstraints,
  computeRmsFromByteTimeDomain,
  computeRmsFromTimeDomain,
  createInitialLiveAudioHealthState,
  describeRecoverableRecording,
  dismissLiveAudioWarning,
  evaluateLiveAudioHealth,
  inspectStreamAudioTrack,
  isFallbackableDeviceError,
  normalizeAudioInputDevices,
  readActiveRecordingAudioStream,
  requestUserMediaWithAudioFallback,
  rmsToMeterPercent,
  smoothMeterPercent,
} from '../src/lib/meeting-recording-health.ts';

const api = vi.hoisted(() => ({
  create: vi.fn(async (..._args: unknown[]) => ({ meetingId: 'm-health-1' })),
  heartbeat: vi.fn(async (..._args: unknown[]) => ({ open: true })),
  linkAdd: vi.fn(async (..._args: unknown[]) => ({})),
  agendaLink: vi.fn(async (..._args: unknown[]) => ({})),
  upload: vi.fn(async (..._args: unknown[]) => undefined),
  invalidate: vi.fn(async () => undefined),
}));

vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    meetings: {
      key: () => ['meetings'],
      consentPolicy: { key: () => ['meetings', 'consentPolicy'] },
      create: { call: api.create },
      captureHeartbeat: { call: api.heartbeat },
      links: { add: { call: api.linkAdd } },
      agenda: { link: { call: api.agendaLink } },
    },
  },
  queryClient: { invalidateQueries: api.invalidate },
  errorMessage: (e: unknown) => String(e),
  uploadMeetingMedia: api.upload,
  sendLiveChunk: vi.fn(),
}));

const toasts = vi.hoisted(() => [] as Array<{ message: string; tone: string }>);
vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone: string) => {
    toasts.push({ message, tone });
  },
}));

const {
  getActiveAudioStream,
  getRecorderSnapshot,
  pauseOrResume,
  resetRecorderForTests,
  setRecorderNavigator,
  startRecording,
  stop,
  uploadRecording,
} = await import('../src/lib/recording-controller.ts');

function memoryStore(): ChunkStore {
  const metas = new Map<string, RecordingMeta>();
  const chunks = new Map<string, Blob[]>();
  return {
    put: (meta) => Promise.resolve(void metas.set(meta.id, meta)),
    append: (id, seq, chunk) =>
      Promise.resolve(void chunks.set(id, Object.assign([...(chunks.get(id) ?? [])], { [seq]: chunk }))),
    list: (scope) => Promise.resolve([...metas.values()].filter((meta) => meta.scope === scope)),
    chunks: (id) => Promise.resolve(chunks.get(id) ?? []),
    remove: (id) => Promise.resolve(void (metas.delete(id), chunks.delete(id))),
  };
}

class FakeRecorder {
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  static isTypeSupported = () => true;
  start() {
    this.state = 'recording';
  }
  pause() {
    this.state = 'paused';
  }
  resume() {
    this.state = 'recording';
  }
  requestData() {}
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['audio']) });
    queueMicrotask(() => this.onstop?.());
  }
}

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

describe('meeting-recording-health pure logic (#12632)', () => {
  it('computes RMS from float and byte time-domain buffers and maps smoothly to 0..100', () => {
    expect(computeRmsFromTimeDomain(new Float32Array(0))).toBe(0);
    expect(computeRmsFromTimeDomain(new Float32Array([0, 0, 0, 0]))).toBe(0);
    expect(computeRmsFromTimeDomain(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5, 5);
    expect(computeRmsFromTimeDomain([Number.NaN, Number.POSITIVE_INFINITY, 0.25])).toBeCloseTo(0.25, 5);

    expect(computeRmsFromByteTimeDomain(new Uint8Array([128, 128, 128]))).toBe(0);
    expect(computeRmsFromByteTimeDomain(new Uint8Array([192, 64, 192, 64]))).toBeCloseTo(0.5, 2);

    expect(rmsToMeterPercent(0)).toBe(0);
    expect(rmsToMeterPercent(Number.NaN)).toBe(0);
    expect(rmsToMeterPercent(0.05)).toBeGreaterThan(20);
    expect(rmsToMeterPercent(0.5)).toBe(100);

    expect(smoothMeterPercent(0, 80)).toBe(44);
    expect(smoothMeterPercent(80, 0)).toBe(60);
    expect(smoothMeterPercent(1, 0)).toBe(0);
  });

  it('builds audio constraints and falls back only on OverconstrainedError or NotFoundError', async () => {
    expect(buildAudioTrackConstraints()).toEqual(DEFAULT_AUDIO_CONSTRAINTS);
    expect(buildAudioTrackConstraints('')).toEqual(DEFAULT_AUDIO_CONSTRAINTS);
    expect(buildAudioTrackConstraints('default')).toEqual(DEFAULT_AUDIO_CONSTRAINTS);
    expect(buildAudioTrackConstraints('  mic-usb-1  ')).toEqual({
      ...DEFAULT_AUDIO_CONSTRAINTS,
      deviceId: { exact: 'mic-usb-1' },
    });

    expect(isFallbackableDeviceError({ name: 'OverconstrainedError' })).toBe(true);
    expect(isFallbackableDeviceError({ name: 'NotFoundError' })).toBe(true);
    expect(isFallbackableDeviceError({ name: 'NotAllowedError' })).toBe(false);
    expect(isFallbackableDeviceError(null)).toBe(false);

    const calls: MediaStreamConstraints[] = [];
    const fallbackStream = { getTracks: () => [] } as unknown as MediaStream;
    const stream = await requestUserMediaWithAudioFallback(
      async (constraints) => {
        calls.push(constraints);
        if (calls.length === 1) throw Object.assign(new Error('stale mic'), { name: 'OverconstrainedError' });
        return fallbackStream;
      },
      { withVideo: true, audioDeviceId: 'stale-mic' },
    );
    expect(stream).toBe(fallbackStream);
    expect(calls).toEqual([
      {
        audio: { echoCancellation: true, noiseSuppression: true, deviceId: { exact: 'stale-mic' } },
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
      },
      {
        audio: { echoCancellation: true, noiseSuppression: true },
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
      },
    ]);

    const deniedCalls: MediaStreamConstraints[] = [];
    await expect(
      requestUserMediaWithAudioFallback(
        async (constraints) => {
          deniedCalls.push(constraints);
          throw Object.assign(new Error('permission denied'), { name: 'NotAllowedError' });
        },
        { withVideo: false, audioDeviceId: 'mic-1' },
      ),
    ).rejects.toThrow('permission denied');
    expect(deniedCalls).toHaveLength(1);
  });

  it('normalizes labeled audioinput devices and filters unlabeled/default/non-audio/duplicate entries', () => {
    const normalized = normalizeAudioInputDevices([
      { kind: 'videoinput', deviceId: 'cam-1', label: 'Webcam' },
      { kind: 'audiooutput', deviceId: 'spk-1', label: 'Speakers' },
      { kind: 'audioinput', deviceId: 'default', label: 'Default - MacBook Pro Microphone' },
      { kind: 'audioinput', deviceId: 'mic-unlabeled', label: '   ' },
      { kind: 'audioinput', deviceId: 'mic-1', label: 'MacBook Pro Microphone' },
      { kind: 'audioinput', deviceId: 'mic-1', label: 'Duplicate MacBook Mic' },
      { kind: 'audioinput', deviceId: 'mic-2', label: '  USB Headset  ' },
    ]);
    expect(normalized).toEqual([
      { deviceId: 'mic-1', label: 'MacBook Pro Microphone' },
      { deviceId: 'mic-2', label: 'USB Headset' },
    ]);
  });

  it('evaluates live audio health: silence >= 15s, pause reset, mute/ended, dismiss, and graceful null RMS', () => {
    let state = createInitialLiveAudioHealthState();

    // Below 15s threshold: no warning yet.
    let evalResult = evaluateLiveAudioHealth(state, {
      phase: 'recording',
      deltaMs: 14_000,
      trackMuted: false,
      trackEnabled: true,
      trackEnded: false,
      rms: 0.001,
    });
    state = evalResult.state;
    expect(evalResult.activeWarning).toBeNull();
    expect(state.silentMs).toBe(14_000);

    // Reaching 15s consecutive silence triggers 'silent'.
    evalResult = evaluateLiveAudioHealth(state, {
      phase: 'recording',
      deltaMs: 1_000,
      trackMuted: false,
      trackEnabled: true,
      trackEnded: false,
      rms: 0.001,
    });
    state = evalResult.state;
    expect(state.silentMs).toBe(SILENCE_WARNING_THRESHOLD_MS);
    expect(evalResult.activeWarning).toBe('silent');

    // Dismissing hides the same ongoing silence warning.
    state = dismissLiveAudioWarning(state);
    evalResult = evaluateLiveAudioHealth(state, {
      phase: 'recording',
      deltaMs: 2_000,
      trackMuted: false,
      trackEnabled: true,
      trackEnded: false,
      rms: 0,
    });
    state = evalResult.state;
    expect(evalResult.activeWarning).toBeNull();
    expect(state.warning).toBe('silent');

    // Voice returning resets silentMs and dismissal.
    evalResult = evaluateLiveAudioHealth(state, {
      phase: 'recording',
      deltaMs: 500,
      trackMuted: false,
      trackEnabled: true,
      trackEnded: false,
      rms: 0.12,
    });
    state = evalResult.state;
    expect(state.silentMs).toBe(0);
    expect(state.dismissedWarning).toBeNull();
    expect(evalResult.activeWarning).toBeNull();
    expect(evalResult.meterPercent).toBeGreaterThan(50);

    // Pausing resets accumulated silence cleanly.
    evalResult = evaluateLiveAudioHealth(
      { silentMs: 12_000, warning: null, dismissedWarning: null },
      {
        phase: 'paused',
        deltaMs: 5_000,
        trackMuted: false,
        trackEnabled: true,
        trackEnded: false,
        rms: 0,
      },
    );
    expect(evalResult.state).toEqual(createInitialLiveAudioHealthState());
    expect(evalResult.activeWarning).toBeNull();
    expect(evalResult.meterPercent).toBe(0);

    // Muted or disabled track warns immediately even when RMS is null (degraded browser).
    evalResult = evaluateLiveAudioHealth(createInitialLiveAudioHealthState(), {
      phase: 'recording',
      deltaMs: 250,
      trackMuted: true,
      trackEnabled: true,
      trackEnded: false,
      rms: null,
    });
    expect(evalResult.activeWarning).toBe('muted');

    // Live unmuted track with unavailable AnalyserNode (rms === null) never falsely warns.
    evalResult = evaluateLiveAudioHealth(createInitialLiveAudioHealthState(), {
      phase: 'recording',
      deltaMs: 20_000,
      trackMuted: false,
      trackEnabled: true,
      trackEnded: false,
      rms: null,
    });
    expect(evalResult.activeWarning).toBeNull();
    expect(evalResult.meterPercent).toBeNull();

    // Ended track warns immediately with 'ended'.
    evalResult = evaluateLiveAudioHealth(createInitialLiveAudioHealthState(), {
      phase: 'recording',
      deltaMs: 250,
      trackMuted: false,
      trackEnabled: true,
      trackEnded: true,
      rms: null,
    });
    expect(evalResult.activeWarning).toBe('ended');
  });

  it('inspects stream audio track muted, enabled, and ended states safely', () => {
    expect(inspectStreamAudioTrack(null)).toEqual({
      hasAudioTrack: false,
      trackMuted: false,
      trackEnabled: true,
      trackEnded: false,
    });

    const mutedStream = {
      getAudioTracks: () => [{ kind: 'audio', readyState: 'live', muted: true, enabled: true }],
    } as unknown as MediaStream;
    expect(inspectStreamAudioTrack(mutedStream)).toEqual({
      hasAudioTrack: true,
      trackMuted: true,
      trackEnabled: true,
      trackEnded: false,
    });

    const endedStream = {
      getAudioTracks: () => [{ kind: 'audio', readyState: 'ended', muted: false, enabled: true }],
    } as unknown as MediaStream;
    expect(inspectStreamAudioTrack(endedStream)).toEqual({
      hasAudioTrack: true,
      trackMuted: true,
      trackEnabled: false,
      trackEnded: true,
    });
  });

  it('classifies recoverable recording metadata cleanly in Vietnamese and English, including partial legacy rows', () => {
    const startedAt = Date.UTC(2026, 11, 20, 9, 30, 0);

    const micLostVi = describeRecoverableRecording(
      { stopped: 'mic_lost', startedAt, elapsedMs: 120_000, kind: 'audio' },
      'vi',
    );
    expect(micLostVi.reasonCode).toBe('mic_lost');
    expect(micLostVi.reasonLabel).toBe('Mất micro');
    expect(micLostVi.reasonTone).toBe('warning');
    expect(micLostVi.kindLabel).toBe('Âm thanh');
    expect(micLostVi.startedAtText).not.toBeNull();

    const storageFullEn = describeRecoverableRecording(
      { stopped: 'storage_full', startedAt, elapsedMs: 45_000, kind: 'video' },
      'en-US',
    );
    expect(storageFullEn.reasonCode).toBe('storage_full');
    expect(storageFullEn.reasonLabel).toBe('Storage full');
    expect(storageFullEn.reasonTone).toBe('destructive');
    expect(storageFullEn.kindLabel).toBe('Video');

    const tabClosedVi = describeRecoverableRecording({ stopped: undefined, elapsedMs: 10_000 }, 'vi');
    expect(tabClosedVi.reasonCode).toBe('tab_closed');
    expect(tabClosedVi.reasonLabel).toBe('Tab bị đóng đột ngột');
    expect(tabClosedVi.kind).toBe('audio');
    expect(tabClosedVi.startedAtText).toBeNull();

    const notUploadedVi = describeRecoverableRecording({ stopped: 'user', startedAt: Number.NaN, elapsedMs: -5 }, 'vi');
    expect(notUploadedVi.reasonCode).toBe('not_uploaded');
    expect(notUploadedVi.reasonLabel).toBe('Chưa tải lên');
    expect(notUploadedVi.startedAtText).toBeNull();
    expect(notUploadedVi.elapsedMs).toBe(0);
  });
});

describe('recording-controller active audio stream & device fallback (#12632)', () => {
  const windowEvents = new EventTarget();
  const baseInput = (store: ChunkStore, extra: Partial<Parameters<typeof startRecording>[0]> = {}) => ({
    store,
    scope: 'acme:u1',
    slug: 'acme',
    title: 'Họp tuần',
    language: 'vi' as const,
    visibility: 'attendees' as const,
    summaryTemplate: 'general' as const,
    withVideo: false,
    liveNotes: false,
    consentMethod: 'told_at_start' as const,
    prefill: {},
    ...extra,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', Object.assign(windowEvents, { location: { pathname: '/acme/meetings/record' } }));
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    toasts.length = 0;
    api.create.mockClear();
    api.upload.mockClear();
    api.heartbeat.mockClear();
    api.invalidate.mockClear();
  });

  afterEach(() => {
    resetRecorderForTests();
    setRecorderNavigator(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('exposes getActiveAudioStream during recording/paused without changing RecorderSnapshot.stream for audio-only capture', async () => {
    const audioTrack = { kind: 'audio', readyState: 'live', muted: false, enabled: true, stop: vi.fn(), addEventListener: vi.fn() };
    const fakeStream = { getTracks: () => [audioTrack], getAudioTracks: () => [audioTrack] } as unknown as MediaStream;
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => fakeStream) } });

    expect(getActiveAudioStream()).toBeNull();
    expect(readActiveRecordingAudioStream()).toBeNull();

    await startRecording(baseInput(memoryStore()));
    expect(getRecorderSnapshot().phase).toBe('recording');
    // Video preview stream remains null for audio-only recording.
    expect(getRecorderSnapshot().stream).toBeNull();
    // Read-only active audio stream exposes the live stream.
    expect(getActiveAudioStream()).toBe(fakeStream);
    expect(readActiveRecordingAudioStream()).toBe(fakeStream);

    pauseOrResume();
    expect(getRecorderSnapshot().phase).toBe('paused');
    expect(getActiveAudioStream()).toBe(fakeStream);

    stop();
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(getRecorderSnapshot().phase).toBe('idle');
    expect(getActiveAudioStream()).toBeNull();
    expect(readActiveRecordingAudioStream()).toBeNull();
  });

  it('passes audioDeviceId to getUserMedia and falls back cleanly on NotFoundError / OverconstrainedError', async () => {
    const audioTrack = { kind: 'audio', readyState: 'live', muted: false, enabled: true, stop: vi.fn(), addEventListener: vi.fn() };
    const fakeStream = { getTracks: () => [audioTrack], getAudioTracks: () => [audioTrack] } as unknown as MediaStream;
    let attempt = 0;
    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      attempt += 1;
      if (attempt === 1) {
        expect(constraints).toEqual({
          audio: { echoCancellation: true, noiseSuppression: true, deviceId: { exact: 'stale-mic-id' } },
          video: false,
        });
        throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
      }
      expect(constraints).toEqual({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false,
      });
      return fakeStream;
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });

    await startRecording(baseInput(memoryStore(), { audioDeviceId: 'stale-mic-id' }));
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(getRecorderSnapshot().phase).toBe('recording');
    expect(getActiveAudioStream()).toBe(fakeStream);
  });

  it('supports skipNavigate option in uploadRecording for sequential batch recovery', async () => {
    const store = memoryStore();
    const open = vi.fn();
    setRecorderNavigator(open);
    const meta: RecordingMeta = {
      id: 'rec-batch-1',
      scope: 'acme:u1',
      meetingId: 'm-batch-1',
      title: 'Batch 1',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: Date.now() - 60_000,
      elapsedMs: 30_000,
      chunkCount: 1,
      updatedAt: 0,
      stopped: 'mic_lost',
    };
    await store.put(meta);
    await store.append(meta.id, 0, new Blob(['audio-data']));

    const ok = await uploadRecording(store, 'acme', meta, false, false, { skipNavigate: true });
    expect(ok).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(await store.list('acme:u1')).toHaveLength(0);
  });
});
