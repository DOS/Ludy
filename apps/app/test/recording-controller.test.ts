// SPDX-License-Identifier: AGPL-3.0-only
// The app-level recorder (#3197): a recording started on the recorder screen keeps running with no screen mounted, the header
// bar's Stop ends and uploads it, leaving or closing the tab asks first (beforeunload), and it stops by itself at the longest
// meeting length. The browser's MediaRecorder, microphone and the device store are fakes; the controller's logic is real.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_MEETING_SECONDS } from '@ludy/kernel-contract';
import type { ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';

const api = vi.hoisted(() => ({
  create: vi.fn(async (..._args: unknown[]) => ({ meetingId: 'm1' })),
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
vi.mock('../src/lib/toast.ts', () => ({ toast: (message: string, tone: string) => void toasts.push({ message, tone }) }));

const { getRecorderSnapshot, isOwnRecording, pauseOrResume, recordingLeftItsOrg, resetRecorderForTests, setRecorderNavigator, setRecorderTranslator, startRecording, stop, stopAndSave, subscribeRecorder, uploadRecording } = await import('../src/lib/recording-controller.ts');
const { getLocalRecording } = await import('../src/lib/recording-indicator.ts');

function memoryStore(): ChunkStore {
  const metas = new Map<string, RecordingMeta>();
  const chunks = new Map<string, Blob[]>();
  return {
    put: (m) => Promise.resolve(void metas.set(m.id, m)),
    append: (id, seq, chunk) => Promise.resolve(void chunks.set(id, Object.assign([...(chunks.get(id) ?? [])], { [seq]: chunk }))),
    list: (scope) => Promise.resolve([...metas.values()].filter((m) => m.scope === scope)),
    chunks: (id) => Promise.resolve(chunks.get(id) ?? []),
    remove: (id) => Promise.resolve(void (metas.delete(id), chunks.delete(id))),
  };
}

class FakeRecorder {
  static last: FakeRecorder | null = null;
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  static isTypeSupported = () => true;
  constructor() {
    FakeRecorder.last = this;
  }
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
    // The browser fires the last chunk, then `stop`.
    this.ondataavailable?.({ data: new Blob(['audio']) });
    queueMicrotask(() => this.onstop?.());
  }
}

const track = { stopped: false, stop() { this.stopped = true; }, addEventListener() {} };
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const windowEvents = new EventTarget();
const input = (store: ChunkStore) => ({
  store, scope: 'acme:u1', slug: 'acme', title: 'Họp', language: 'vi' as const, visibility: 'attendees' as const, summaryTemplate: 'general' as const,
  withVideo: false, liveNotes: false, consentMethod: 'in_invite' as const, prefill: {},
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', Object.assign(windowEvents, { location: { pathname: '/acme/meetings/record' } }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
  track.stopped = false;
  FakeRecorder.last = null;
  toasts.length = 0;
  api.upload.mockClear();
  api.heartbeat.mockClear();
  api.linkAdd.mockClear();
  api.agendaLink.mockClear();
  api.invalidate.mockClear();
  api.create.mockClear();
});
afterEach(() => {
  resetRecorderForTests();
  setRecorderNavigator(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the app-level recorder', () => {
  it('keeps recording with no screen mounted, and shows the bar with the elapsed time', async () => {
    expect(getRecorderSnapshot().meetingId).toBeNull();
    await startRecording(input(memoryStore()));
    expect(getRecorderSnapshot().phase).toBe('recording');
    expect(getRecorderSnapshot().meetingId).toBe('m1');
    expect(getLocalRecording()).toMatchObject({ meetingId: 'm1', paused: false, slug: 'acme' });
    // Nothing subscribes (the recorder screen is gone): time passes and the microphone is still open.
    vi.advanceTimersByTime(60_000);
    expect(FakeRecorder.last?.state).toBe('recording');
    expect(track.stopped).toBe(false);
    expect(getLocalRecording()?.elapsedMs()).toBeGreaterThanOrEqual(60_000);
  });

  it('pauses and resumes, and the bar says so', async () => {
    await startRecording(input(memoryStore()));
    pauseOrResume();
    expect(getRecorderSnapshot().phase).toBe('paused');
    expect(getRecorderSnapshot().meetingId).toBe('m1');
    expect(getLocalRecording()?.paused).toBe(true);
    pauseOrResume();
    expect(getRecorderSnapshot().meetingId).toBe('m1');
    expect(getLocalRecording()?.paused).toBe(false);
  });

  it('asks before the tab is closed while it records, and not when nothing records', async () => {
    const asked = () => {
      const event = new Event('beforeunload', { cancelable: true });
      windowEvents.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(asked()).toBe(false);
    await startRecording(input(memoryStore()));
    expect(asked()).toBe(true);
    stop();
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(getRecorderSnapshot().phase).toBe('idle');
    expect(asked()).toBe(false);
  });

  it('the bar\'s Stop ends the recording, uploads it from the device and opens the meeting', async () => {
    const store = memoryStore();
    const open = vi.fn();
    setRecorderNavigator(open);
    await startRecording(input(store));
    vi.advanceTimersByTime(5_000);
    getLocalRecording()?.stop?.();
    expect(getRecorderSnapshot().phase).toBe('uploading');
    expect(getLocalRecording()).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(api.upload.mock.calls[0]?.slice(0, 2)).toEqual(['m1', 'audio']);
    expect(api.upload.mock.calls[0]?.[4]).toBeUndefined(); // the recorder's own click: no stop reason
    expect(track.stopped).toBe(true);
    expect(getRecorderSnapshot().phase).toBe('idle');
    expect(getRecorderSnapshot().meetingId).toBeNull();
    expect(open).toHaveBeenCalledWith('acme', 'm1');
    expect(await store.list('acme:u1')).toHaveLength(0);
  });

  it('stopped from another screen, it uploads and offers the meeting instead of jumping there', async () => {
    const open = vi.fn();
    setRecorderNavigator(open);
    await startRecording(input(memoryStore()));
    (window as unknown as { location: { pathname: string } }).location.pathname = '/acme/overview';
    stop();
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(toasts.at(-1)?.tone).toBe('success');
  });

  it('stops by itself at the longest meeting length and says why', async () => {
    await startRecording(input(memoryStore()));
    await vi.advanceTimersByTimeAsync(MAX_MEETING_SECONDS * 1000 + 1000);
    await flush();
    expect(toasts.some((t) => t.message === 'record.maxLength')).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('a device that refuses the microphone ends the start with the words, and no bar', async () => {
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => Promise.reject(new Error('denied')) } });
    await startRecording(input(memoryStore()));
    expect(getRecorderSnapshot()).toMatchObject({ phase: 'idle', error: 'record.deviceDenied', meetingId: null });
    expect(getLocalRecording()).toBeNull();
  });

  it('two starts at the same moment make one recording', async () => {
    const store = memoryStore();
    await Promise.all([startRecording(input(store)), startRecording(input(store))]);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(getRecorderSnapshot().phase).toBe('recording');
  });

  it('a start with other details makes its own meeting, not the one a failed start left behind', async () => {
    api.create.mockClear();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
    const broken = { ...memoryStore(), put: () => Promise.reject(new Error('full')) };
    await startRecording(input(broken));
    expect(getRecorderSnapshot().phase).toBe('idle');
    await startRecording({ ...input(memoryStore()), title: 'Họp khác' });
    expect(api.create).toHaveBeenCalledTimes(2);
  });

  it('Stop while the browser already ended the recorder does not throw', async () => {
    await startRecording(input(memoryStore()));
    if (FakeRecorder.last) FakeRecorder.last.state = 'inactive';
    expect(() => stop()).not.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('a second start while one runs does nothing, and subscribers hear each change', async () => {
    const seen: string[] = [];
    const off = subscribeRecorder(() => seen.push(getRecorderSnapshot().phase));
    await startRecording(input(memoryStore()));
    await startRecording(input(memoryStore()));
    off();
    expect(seen).toEqual(['starting', 'recording']);
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('stopAndSave (sign-out, another org) stops, uploads and answers when it is saved, with nothing said or opened', async () => {
    const open = vi.fn();
    setRecorderNavigator(open);
    await startRecording(input(memoryStore()));
    let saved = false;
    const leaving = stopAndSave({ quiet: true }).then(() => void (saved = true));
    expect(getRecorderSnapshot().phase).toBe('uploading');
    expect(saved).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    await leaving;
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(track.stopped).toBe(true);
    expect(getRecorderSnapshot().phase).toBe('idle');
    expect(open).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(0);
    // Quiet is for that one leaving: the next recording speaks again.
    await startRecording(input(memoryStore()));
    stop();
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(toasts.at(-1)?.tone).toBe('success');
  });

  it('stopAndSave with nothing running answers at once', async () => {
    await expect(stopAndSave({ quiet: true })).resolves.toBeUndefined();
  });

  it('stopAndSave gives up a start still waiting for the microphone and releases it', async () => {
    let grant: (stream: unknown) => void = () => undefined;
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => new Promise((resolve) => void (grant = resolve)) } });
    const starting = startRecording(input(memoryStore()));
    expect(getRecorderSnapshot().phase).toBe('starting');
    await flush();
    const leaving = stopAndSave({ quiet: true });
    grant({ getTracks: () => [track], getAudioTracks: () => [track] });
    await starting;
    await leaving;
    expect(getRecorderSnapshot().phase).toBe('idle');
    expect(track.stopped).toBe(true);
    expect(FakeRecorder.last?.state ?? 'inactive').not.toBe('recording');
  });

  it('stopAndSave does not wait for ever on an upload that hangs', async () => {
    api.upload.mockImplementationOnce(() => new Promise(() => undefined));
    await startRecording(input(memoryStore()));
    const leaving = stopAndSave({ quiet: true });
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(leaving).resolves.toBeUndefined();
  });

  it('an org switch ends a recording of the other org, and nothing else does', () => {
    const running = { slug: 'acme', phase: 'recording' as const };
    expect(recordingLeftItsOrg('acme', running)).toBe(false);
    expect(recordingLeftItsOrg('other', running)).toBe(true);
    expect(recordingLeftItsOrg('other', { slug: 'acme', phase: 'paused' })).toBe(true);
    // Outside any org (the org list, the account screens) the recording goes on, with the bar.
    expect(recordingLeftItsOrg(undefined, running)).toBe(false);
    expect(recordingLeftItsOrg('other', { slug: 'acme', phase: 'uploading' })).toBe(false);
    expect(recordingLeftItsOrg('other', { slug: null, phase: 'idle' })).toBe(false);
  });
});

// One meeting, one live capture (ADR-0055 slice 1, #4123): the recorder says it is a capture, keeps the server told it is alive, ends the capture when it stops, and words a refusal.
describe('the capture of a call', () => {
  it('starts the meeting as a capture, naming the calendar event it was started from', async () => {
    await startRecording(input(memoryStore()));
    expect(api.create.mock.calls[0]?.[0]).toMatchObject({ capture: {} });
    resetRecorderForTests();
    await startRecording({ ...input(memoryStore()), prefill: { agendaId: '0195f2b0-0000-7000-8000-000000000009' } });
    expect(api.create.mock.calls[1]?.[0]).toMatchObject({ capture: { agendaId: '0195f2b0-0000-7000-8000-000000000009' } });
  });

  it('beats every 30 seconds while it records, whatever the server answers, and ends the capture at once on the member\'s stop', async () => {
    await startRecording(input(memoryStore()));
    expect(api.heartbeat).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(api.heartbeat).toHaveBeenCalledTimes(1);
    expect(api.heartbeat).toHaveBeenLastCalledWith({ meetingId: 'm1' });
    // A beat that fails, and one answered "not open", leave the recording running.
    api.heartbeat.mockImplementationOnce(async () => Promise.reject(new Error('offline')));
    vi.advanceTimersByTime(30_000);
    api.heartbeat.mockImplementationOnce(async () => ({ open: false }));
    vi.advanceTimersByTime(30_000);
    await flush();
    expect(api.heartbeat).toHaveBeenCalledTimes(3);
    expect(getRecorderSnapshot().phase).toBe('recording');
    expect(FakeRecorder.last?.state).toBe('recording');
    stop();
    expect(api.heartbeat).toHaveBeenLastCalledWith({ meetingId: 'm1', end: true });
    const beats = api.heartbeat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    // The end is sent once, and nothing beats after it.
    vi.advanceTimersByTime(120_000);
    expect(api.heartbeat).toHaveBeenCalledTimes(beats);
  });

  it('ends the capture too when the recording stops by itself', async () => {
    await startRecording(input(memoryStore()));
    FakeRecorder.last!.stop();
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(api.heartbeat).toHaveBeenLastCalledWith({ meetingId: 'm1', end: true });
    expect(api.heartbeat.mock.calls.filter((c) => (c[0] as { end?: boolean }).end).length).toBe(1);
  });

  it('frees the call at once when the recorder never started after the meeting was made, and a retry opens a fresh capture', async () => {
    const store = memoryStore();
    // The device store refuses the first write, after the meeting exists: the start fails, and the capture of the call is ended with it.
    const failing: ChunkStore = { ...store, put: () => Promise.reject(new Error('store full')) };
    const agendaPrefill = { agendaId: '0195f2b0-0000-7000-8000-000000000009' };
    await startRecording({ ...input(failing), prefill: agendaPrefill });
    expect(getRecorderSnapshot().phase).toBe('idle');
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.heartbeat).toHaveBeenCalledTimes(1);
    expect(api.heartbeat).toHaveBeenLastCalledWith({ meetingId: 'm1', end: true });
    // Nothing beats afterwards.
    vi.advanceTimersByTime(120_000);
    expect(api.heartbeat).toHaveBeenCalledTimes(1);
    // Retrying with the exact same inputs asks the server again (never reusing the permanently stopped capture) and beats while recording.
    await startRecording({ ...input(store), prefill: agendaPrefill });
    expect(getRecorderSnapshot().phase).toBe('recording');
    expect(api.create).toHaveBeenCalledTimes(2);
    expect(api.create.mock.calls[1]?.[0]).toMatchObject({ capture: agendaPrefill });
    vi.advanceTimersByTime(30_000);
    expect(api.heartbeat).toHaveBeenCalledTimes(2);
    expect(api.heartbeat).toHaveBeenLastCalledWith({ meetingId: 'm1' });
  });

  it('says in words which kind of client holds a call that is already recorded and since when, and starts nothing', async () => {
    const refusal = Object.assign(new Error('This meeting is already being recorded'), { code: 'CAPTURE_ALREADY_RUNNING', status: 409, data: { kind: 'extension', since: '2027-01-20T07:02:00.000Z' } });
    api.create.mockImplementationOnce(async () => Promise.reject(refusal));
    FakeRecorder.last = null;
    await startRecording(input(memoryStore()));
    const snapshot = getRecorderSnapshot();
    expect(snapshot.phase).toBe('idle');
    expect(snapshot.error).toContain('record.captureRunning');
    expect(snapshot.error).not.toContain('This meeting is already being recorded');
    expect(FakeRecorder.last).toBeNull();
    expect(api.heartbeat).not.toHaveBeenCalled();
    // Desktop capture conflicts name Ludy Desktop via record.captureKindDesktop.
    setRecorderTranslator((key, params) => (params ? `${key}:${JSON.stringify(params)}` : key));
    try {
      api.create.mockImplementationOnce(async () =>
        Promise.reject(Object.assign(new Error('This meeting is already being recorded'), { code: 'CAPTURE_ALREADY_RUNNING', status: 409, data: { kind: 'desktop', since: '2027-01-20T07:02:00.000Z' } })),
      );
      await startRecording(input(memoryStore()));
      expect(getRecorderSnapshot().phase).toBe('idle');
      expect(getRecorderSnapshot().error).toContain('record.captureRunning');
      expect(getRecorderSnapshot().error).toContain('record.captureKindDesktop');
    } finally {
      setRecorderTranslator((key) => key);
    }
    // The capture that holds it is the recorder's own, of another meeting (the recorder rule, #5917): said as theirs.
    setRecorderTranslator((key, params) => (params ? `${key}:${JSON.stringify(params)}` : key));
    try {
      api.create.mockImplementationOnce(async () =>
        Promise.reject(Object.assign(new Error('This meeting is already being recorded'), { code: 'CAPTURE_ALREADY_RUNNING', status: 409, data: { kind: 'extension', since: '2027-01-20T07:02:00.000Z', own: true } })),
      );
      await startRecording(input(memoryStore()));
      expect(getRecorderSnapshot().phase).toBe('idle');
      expect(getRecorderSnapshot().error).toContain('record.captureRunningOwn');
      expect(getRecorderSnapshot().error).toContain('record.captureKindExtension');
      expect(getRecorderSnapshot().error).not.toContain('record.captureRunning:');
    } finally {
      setRecorderTranslator((key) => key);
    }
    // Any other refusal keeps its own message.
    api.create.mockImplementationOnce(async () => Promise.reject(Object.assign(new Error('boom'), { code: 'INTERNAL' })));
    await startRecording(input(memoryStore()));
    expect(getRecorderSnapshot().error).toBe('Error: boom');
    // Unreadable capture refusal details fall back to errorMessage rather than formatting raw placeholders.
    api.create.mockImplementationOnce(async () => Promise.reject(Object.assign(new Error('fallback'), { code: 'CAPTURE_ALREADY_RUNNING', status: 409 })));
    await startRecording(input(memoryStore()));
    expect(getRecorderSnapshot().error).toBe('Error: fallback');
  });

  it('does not reuse a cached failed-start meeting across different calendar events', async () => {
    const broken = { ...memoryStore(), put: () => Promise.reject(new Error('full')) };
    await startRecording({ ...input(broken), prefill: { agendaId: '0195f2b0-0000-7000-8000-000000000001' } });
    expect(getRecorderSnapshot().phase).toBe('idle');
    await startRecording({ ...input(memoryStore()), prefill: { agendaId: '0195f2b0-0000-7000-8000-000000000002' } });
    expect(api.create).toHaveBeenCalledTimes(2);
    expect(api.create.mock.calls[1]?.[0]).toMatchObject({ capture: { agendaId: '0195f2b0-0000-7000-8000-000000000002' } });
  });

  it('passes selected projectId, partyId, and dealId atomically to meetings.create without duplicating party link or re-adding cleared prefill (#8913)', async () => {
    const projectId = '0195f2b0-0000-7000-8000-000000000101';
    const partyId = '0195f2b0-0000-7000-8000-000000000102';
    const dealId = '0195f2b0-0000-7000-8000-000000000103';
    await startRecording({
      ...input(memoryStore()),
      projectId,
      partyId,
      dealId,
      prefill: { partyId },
    });
    expect(api.create.mock.calls[0]?.[0]).toMatchObject({ projectId, partyId, dealId });
    expect(api.linkAdd).not.toHaveBeenCalled();

    resetRecorderForTests();
    api.create.mockClear();
    api.linkAdd.mockClear();

    // Empty strings are omitted from meetings.create, and an explicitly cleared partyId does not fall back to prefill.partyId.
    await startRecording({
      ...input(memoryStore()),
      projectId: '',
      partyId: '',
      dealId: '',
      prefill: { partyId },
    });
    const payload = api.create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('projectId');
    expect(payload).not.toHaveProperty('partyId');
    expect(payload).not.toHaveProperty('dealId');
    expect(api.linkAdd).not.toHaveBeenCalled();
  });

  it('fails closed and invalidates consentPolicy on 422 CONSENT_METHOD_NOT_ALLOWED (#9908)', async () => {
    api.invalidate.mockClear();
    api.create.mockImplementationOnce(async () =>
      Promise.reject(Object.assign(new Error('strict org requires written consent'), { code: 'CONSENT_METHOD_NOT_ALLOWED', status: 422 })),
    );
    await startRecording(input(memoryStore()));
    expect(getRecorderSnapshot().phase).toBe('idle');
    expect(getRecorderSnapshot().error).toContain('strict org requires written consent');
    expect(FakeRecorder.last).toBeNull();
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: ['meetings', 'consentPolicy'] });
  });
});

// Teardown and recovery (#9972): a failing browser recorder or device store never leaves the recorder on 'recording' or
// 'uploading' with the microphone open, late chunks are kept, a quiet leaving never silences the next recording, and a Retry
// clicked twice uploads once.
describe('teardown and recovery', () => {
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(0);
    await flush();
  };

  it('a recorder error releases the devices, uploads what the device holds and returns to idle, once', async () => {
    await startRecording(input(memoryStore()));
    const recorder = FakeRecorder.last!;
    recorder.ondataavailable?.({ data: new Blob(['audio']) });
    recorder.onerror?.(new Event('error'));
    await settle();
    // The browser also fires `stop` after an error: nothing is uploaded twice.
    recorder.onstop?.();
    await settle();
    expect(track.stopped).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(api.upload.mock.calls[0]?.[4]).toBe('unknown');
    expect(getRecorderSnapshot().phase).toBe('idle');
    expect(getLocalRecording()).toBeNull();
  });

  it('an error on a recorder the browser already ended waits for its stop event, so the last chunk is kept', async () => {
    await startRecording(input(memoryStore()));
    const recorder = FakeRecorder.last!;
    recorder.state = 'inactive';
    recorder.onerror?.(new Event('error'));
    await flush();
    expect(api.upload).not.toHaveBeenCalled();
    recorder.ondataavailable?.({ data: new Blob(['last']) });
    recorder.onstop?.();
    await settle();
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(await (api.upload.mock.calls[0]![2] as File).text()).toBe('last');
    // The fallback timer finds the end already handled.
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('an error with no stop event after it still ends the recording', async () => {
    await startRecording(input(memoryStore()));
    const recorder = FakeRecorder.last!;
    recorder.ondataavailable?.({ data: new Blob(['audio']) });
    recorder.state = 'inactive';
    recorder.onerror?.(new Event('error'));
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(track.stopped).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('a recorder whose stop throws still releases the devices and never stays on uploading', async () => {
    await startRecording(input(memoryStore()));
    const recorder = FakeRecorder.last!;
    recorder.ondataavailable?.({ data: new Blob(['audio']) });
    recorder.stop = () => {
      throw new Error('InvalidStateError');
    };
    expect(() => stop()).not.toThrow();
    await settle();
    expect(track.stopped).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('Stop on a recorder the browser already ended waits briefly for its stop event, then uploads and returns to idle', async () => {
    await startRecording(input(memoryStore()));
    const recorder = FakeRecorder.last!;
    recorder.ondataavailable?.({ data: new Blob(['audio']) });
    recorder.state = 'inactive';
    recorder.onstop = null;
    stop();
    await settle();
    expect(getRecorderSnapshot().phase).toBe('uploading');
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(track.stopped).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('pause and resume on a recorder that refuses them keep the phase and do not throw', async () => {
    await startRecording(input(memoryStore()));
    const recorder = FakeRecorder.last!;
    recorder.pause = () => {
      throw new Error('InvalidStateError');
    };
    expect(() => pauseOrResume()).not.toThrow();
    expect(getRecorderSnapshot().phase).toBe('recording');
  });

  it('a chunk that arrives while the earlier writes are awaited is kept in the upload', async () => {
    const base = memoryStore();
    let release: () => void = () => undefined;
    let held = false;
    const store: ChunkStore = {
      ...base,
      append: async (id, seq, chunk) => {
        if (!held) {
          held = true;
          await new Promise<void>((resolve) => void (release = resolve));
        }
        return base.append(id, seq, chunk);
      },
    };
    await startRecording(input(store));
    const recorder = FakeRecorder.last!;
    stop();
    await flush();
    // A late chunk while the first write is still held.
    recorder.ondataavailable?.({ data: new Blob(['late']) });
    release();
    await settle();
    expect(api.upload).toHaveBeenCalledTimes(1);
    const file = api.upload.mock.calls[0]?.[2] as File;
    expect(await file.text()).toBe('audiolate');
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('a quiet leaving that gave up a start does not silence the next recording', async () => {
    let grant: (stream: unknown) => void = () => undefined;
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => new Promise((resolve) => void (grant = resolve)) } });
    const starting = startRecording(input(memoryStore()));
    await flush();
    const leaving = stopAndSave({ quiet: true });
    grant({ getTracks: () => [track], getAudioTracks: () => [track] });
    await starting;
    await leaving;
    expect(getRecorderSnapshot().phase).toBe('idle');
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
    const open = vi.fn();
    setRecorderNavigator(open);
    await startRecording(input(memoryStore()));
    stop();
    await settle();
    expect(toasts.at(-1)?.tone).toBe('success');
    expect(open).toHaveBeenCalledWith('acme', 'm1');
  });

  it('a second upload while one runs sends nothing twice', async () => {
    const store = memoryStore();
    const meta: RecordingMeta = {
      id: 'r1', scope: 'acme:u1', meetingId: 'm9', title: 'Họp', kind: 'audio', mimeType: 'audio/webm', startedAt: 0, chunkCount: 1, elapsedMs: 5000, updatedAt: 0,
    };
    await store.put(meta);
    await store.append('r1', 0, new Blob(['audio']));
    let finish: () => void = () => undefined;
    api.upload.mockImplementationOnce(() => new Promise<undefined>((resolve) => void (finish = () => resolve(undefined))));
    const first = uploadRecording(store, 'acme', meta);
    await flush();
    await expect(uploadRecording(store, 'acme', meta)).resolves.toBe(false);
    finish();
    await expect(first).resolves.toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(getRecorderSnapshot().busyId).toBeNull();
  });

  it('a lock taken again on a quick visibility change releases the one it replaces', async () => {
    const locks: Array<{ released: boolean; release(): Promise<void> }> = [];
    const wakeLock = {
      request: async () => {
        const lock = { released: false, release: async () => void (lock.released = true) };
        locks.push(lock);
        return lock;
      },
    };
    vi.stubGlobal('navigator', { wakeLock, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
    await startRecording(input(memoryStore()));
    expect(locks).toHaveLength(1);
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(locks).toHaveLength(3);
    expect(locks.slice(0, 2).map((l) => l.released)).toEqual([true, true]);
    expect(locks[2]?.released).toBe(false);
  });
});

// Hardening (#10426): stop-reason ordering, live stopFallback, all-tracks-ended auto-stop, post-upload isolation,
// cross-org navigation guard, abortStart and start-throw cleanup, concurrent busyId, throwing subscribers, and wake-lock/document guards.
describe('controller hardening (#10426)', () => {
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(0);
    await flush();
  };

  it('awaits pending markStopped("user") before onStopped fallback so unknown never clobbers user', async () => {
    const base = memoryStore();
    const stopReasonsWritten: Array<RecordingMeta['stopped']> = [];
    let releaseUserStop: () => void = () => undefined;
    let held = false;
    const store: ChunkStore = {
      ...base,
      put: async (meta) => {
        if (meta.stopped !== undefined) stopReasonsWritten.push(meta.stopped);
        if (meta.stopped === 'user' && !held) {
          held = true;
          await new Promise<void>((resolve) => void (releaseUserStop = resolve));
        }
        return base.put(meta);
      },
    };
    await startRecording(input(store));
    stop();
    await settle();
    expect(api.upload).not.toHaveBeenCalled();
    releaseUserStop();
    await settle();
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(api.upload.mock.calls[0]?.[4]).toBeUndefined();
    expect(stopReasonsWritten).toContain('user');
    expect(stopReasonsWritten).not.toContain('unknown');
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('awaits pending markStopped("mic_lost") and auto-stops when all tracks end without recorder.onstop', async () => {
    const base = memoryStore();
    const stopReasonsWritten: Array<RecordingMeta['stopped']> = [];
    let releaseMicLost: () => void = () => undefined;
    let held = false;
    const store: ChunkStore = {
      ...base,
      put: async (meta) => {
        if (meta.stopped !== undefined) stopReasonsWritten.push(meta.stopped);
        if (meta.stopped === 'mic_lost' && !held) {
          held = true;
          await new Promise<void>((resolve) => void (releaseMicLost = resolve));
        }
        return base.put(meta);
      },
    };
    const micTrack = Object.assign(new EventTarget(), {
      readyState: 'live' as 'live' | 'ended',
      stopped: false,
      stop() {
        this.stopped = true;
      },
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] }) } });
    await startRecording(input(store));
    micTrack.readyState = 'ended';
    micTrack.dispatchEvent(new Event('ended'));
    await settle();
    expect(api.upload).not.toHaveBeenCalled();
    releaseMicLost();
    await settle();
    expect(micTrack.stopped).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(api.upload.mock.calls[0]?.[4]).toBe('mic_lost');
    expect(stopReasonsWritten).toContain('mic_lost');
    expect(stopReasonsWritten).not.toContain('unknown');
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('finishes a live recorder whose stop() never emits onstop via stopFallback and releases tracks', async () => {
    await startRecording(input(memoryStore()));
    const recorder = FakeRecorder.last!;
    recorder.ondataavailable?.({ data: new Blob(['audio']) });
    recorder.stop = () => {
      // Stuck browser/hardware stream: stays active and never fires onstop.
    };
    stop();
    await settle();
    expect(getRecorderSnapshot().phase).toBe('uploading');
    expect(api.upload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(track.stopped).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(api.upload.mock.calls[0]?.[4]).toBeUndefined();
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('ignores stale track ended events from superseded sessions and does not auto-stop tracks lacking readyState', async () => {
    const staleTrack = Object.assign(new EventTarget(), {
      readyState: 'live' as 'live' | 'ended',
      stopped: false,
      stop() {
        this.stopped = true;
      },
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [staleTrack], getAudioTracks: () => [staleTrack] }) } });
    await startRecording(input(memoryStore()));
    stop();
    await settle();
    expect(api.upload).toHaveBeenCalledTimes(1);

    const mockTrackWithoutReadyState = Object.assign(new EventTarget(), {
      stopped: false,
      stop() {
        this.stopped = true;
      },
    });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [mockTrackWithoutReadyState], getAudioTracks: () => [mockTrackWithoutReadyState] }) } });
    await startRecording(input(memoryStore()));

    staleTrack.readyState = 'ended';
    staleTrack.dispatchEvent(new Event('ended'));
    mockTrackWithoutReadyState.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(1500);
    await flush();

    expect(getRecorderSnapshot().phase).toBe('recording');
    expect(mockTrackWithoutReadyState.stopped).toBe(false);
    expect(api.upload).toHaveBeenCalledTimes(1);
  });

  it('isolates post-upload store.remove and invalidateQueries failures and removes deleted IDs from ownIds', async () => {
    const base = memoryStore();
    const meta: RecordingMeta = {
      id: 'r-remove-fail', scope: 'acme:u1', meetingId: 'm9', title: 'Họp', kind: 'audio', mimeType: 'audio/webm', startedAt: 0, chunkCount: 1, elapsedMs: 5000, updatedAt: 0,
    };
    await base.put(meta);
    await base.append(meta.id, 0, new Blob(['audio']));
    const failingRemoveStore: ChunkStore = {
      ...base,
      remove: vi.fn(async () => Promise.reject(new Error('idb locked'))),
    };
    const open = vi.fn();
    setRecorderNavigator(open);
    const ok = await uploadRecording(failingRemoveStore, 'acme', meta, false, true);
    expect(ok).toBe(true);
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: ['meetings'] });
    expect(getRecorderSnapshot().error).toBeNull();
    expect(toasts.at(-1)?.tone).toBe('success');
    expect(toasts.some((t) => t.message.includes('record.uploadFailed'))).toBe(false);
    expect(open).toHaveBeenCalledWith('acme', 'm9');

    // Now verify invalidateQueries failure still returns true and cleans ownIds after store.remove succeeds.
    const store2 = memoryStore();
    api.invalidate.mockImplementationOnce(async () => Promise.reject(new Error('query cache failed')));
    await startRecording(input(store2));
    const liveId = (await store2.list('acme:u1'))[0]!.id;
    expect(isOwnRecording(liveId)).toBe(true);
    stop();
    await settle();
    expect(await store2.list('acme:u1')).toHaveLength(0);
    expect(isOwnRecording(liveId)).toBe(false);
    expect(getRecorderSnapshot().error).toBeNull();
    expect(getRecorderSnapshot().phase).toBe('idle');
    expect(toasts.at(-1)?.tone).toBe('success');
    expect(toasts.some((t) => t.message.includes('record.uploadFailed'))).toBe(false);
  });

  it('does not navigate back to the old org when pathname switches to another org mid-upload', async () => {
    const open = vi.fn();
    setRecorderNavigator(open);
    let finishUpload: () => void = () => undefined;
    api.upload.mockImplementationOnce(() => new Promise<undefined>((resolve) => void (finishUpload = () => resolve(undefined))));
    await startRecording(input(memoryStore()));
    stop();
    await settle();
    (window as unknown as { location: { pathname: string } }).location.pathname = '/beta/meetings/record';
    finishUpload();
    await settle();
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(toasts.at(-1)?.tone).toBe('success');
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('skips prefill links when abortStart is set during meetings.create and suppresses quiet prefillFailed toasts', async () => {
    let finishCreate: (v: { meetingId: string }) => void = () => undefined;
    api.create.mockImplementationOnce(() => new Promise<{ meetingId: string }>((resolve) => void (finishCreate = resolve)));
    const starting = startRecording({
      ...input(memoryStore()),
      prefill: { partyId: 'p1', calendarEventId: 'c1', agendaId: 'a1' },
    });
    await flush();
    const leaving = stopAndSave({ quiet: true });
    finishCreate({ meetingId: 'm1' });
    await starting;
    await leaving;
    expect(api.linkAdd).not.toHaveBeenCalled();
    expect(api.agendaLink).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(0);
    expect(getRecorderSnapshot().phase).toBe('idle');

    // Also verify a prefill rejection while quiet/abortStart is active emits no links.prefillFailed toast.
    let failLink: (err: Error) => void = () => undefined;
    api.linkAdd.mockImplementationOnce(() => new Promise((_, reject) => void (failLink = reject)));
    const starting2 = startRecording({
      ...input(memoryStore()),
      prefill: { calendarEventId: 'c2' },
    });
    await flush();
    const leaving2 = stopAndSave({ quiet: true });
    failLink(new Error('link down'));
    await starting2;
    await leaving2;
    expect(toasts).toHaveLength(0);
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('cleans up the 0-chunk IDB orphan, ownIds, and quiet state when recorder.start() throws', async () => {
    const store = memoryStore();
    const createdIds: string[] = [];
    const trackedStore: ChunkStore = {
      ...store,
      put: async (meta) => {
        createdIds.push(meta.id);
        return store.put(meta);
      },
    };
    let leaving: Promise<void> | null = null;
    class FailingStartRecorder extends FakeRecorder {
      override start() {
        leaving = stopAndSave({ quiet: true });
        throw new Error('encoder init failed');
      }
    }
    vi.stubGlobal('MediaRecorder', FailingStartRecorder);
    await startRecording(input(trackedStore));
    await leaving;
    expect(createdIds).toHaveLength(1);
    expect(await store.list('acme:u1')).toHaveLength(0);
    expect(isOwnRecording(createdIds[0]!)).toBe(false);
    expect(getRecorderSnapshot()).toMatchObject({ phase: 'idle', meetingId: null, slug: null });
    expect(getRecorderSnapshot().error).toContain('encoder init failed');
    expect(track.stopped).toBe(true);
    expect(api.heartbeat).toHaveBeenLastCalledWith({ meetingId: 'm1', end: true });

    // A subsequent recording still announces success (quiet was reset).
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    await startRecording(input(store));
    stop();
    await settle();
    expect(toasts.at(-1)?.tone).toBe('success');
  });

  it('preserves concurrent inFlight busyId when onStopped exits in finally', async () => {
    const sharedId = '00000000-0000-0000-0000-000000000001' as const;
    const store = memoryStore();
    const recovered: RecordingMeta = {
      id: sharedId, scope: 'acme:u1', meetingId: 'm-rec', title: 'Họp cũ', kind: 'audio', mimeType: 'audio/webm', startedAt: 0, chunkCount: 1, elapsedMs: 5000, updatedAt: 0,
    };
    await store.put(recovered);
    await store.append(sharedId, 0, new Blob(['old']));
    let finishRecovery: () => void = () => undefined;
    api.upload.mockImplementationOnce(() => new Promise<undefined>((resolve) => void (finishRecovery = () => resolve(undefined))));
    const recoveryPromise = uploadRecording(store, 'acme', recovered);
    await flush();
    expect(getRecorderSnapshot().busyId).toBe(sharedId);

    const uuidSpy = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(sharedId);
    try {
      await startRecording(input(memoryStore()));
    } finally {
      uuidSpy.mockRestore();
    }
    stop();
    await settle();
    expect(getRecorderSnapshot().phase).toBe('idle');
    expect(getRecorderSnapshot().busyId).toBe(sharedId);

    finishRecovery();
    await expect(recoveryPromise).resolves.toBe(true);
    expect(getRecorderSnapshot().busyId).toBeNull();
  });

  it('isolates throwing subscribers in patch() so later listeners and stopAndSave still run', async () => {
    const seen: string[] = [];
    const offBad = subscribeRecorder(() => {
      throw new Error('broken listener');
    });
    const offGood = subscribeRecorder(() => {
      seen.push(getRecorderSnapshot().phase);
    });
    try {
      await startRecording(input(memoryStore()));
      const leaving = stopAndSave({ quiet: true });
      await settle();
      await expect(leaving).resolves.toBeUndefined();
      // stop() sets phase='uploading', uploadRecording() sets busyId while still uploading, then finally returns to 'idle'.
      expect(seen).toEqual(['starting', 'recording', 'uploading', 'uploading', 'idle']);
    } finally {
      offBad();
      offGood();
    }
  });

  it('does not re-acquire or leak wake lock once stoppedHandled is true', async () => {
    const locks: Array<{ released: boolean; release(): Promise<void> }> = [];
    let resolvePendingLock: (lock: { released: boolean; release(): Promise<void> }) => void = () => undefined;
    const wakeRequest = vi.fn(async () => {
      if (locks.length === 0) {
        const first = { released: false, release: async () => void (first.released = true) };
        locks.push(first);
        return first;
      }
      return await new Promise<{ released: boolean; release(): Promise<void> }>((resolve) => {
        resolvePendingLock = resolve;
      });
    });
    vi.stubGlobal('navigator', { wakeLock: { request: wakeRequest }, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } });

    const base = memoryStore();
    let releaseChunk: () => void = () => undefined;
    let held = false;
    const store: ChunkStore = {
      ...base,
      append: async (id, seq, chunk) => {
        if (!held) {
          held = true;
          await new Promise<void>((resolve) => void (releaseChunk = resolve));
        }
        return base.append(id, seq, chunk);
      },
    };
    await startRecording(input(store));
    expect(wakeRequest).toHaveBeenCalledTimes(1);

    // Start an in-flight wake-lock re-acquisition before stop.
    document.dispatchEvent(new Event('visibilitychange'));
    expect(wakeRequest).toHaveBeenCalledTimes(2);

    // Trigger stop so onStopped sets stoppedHandled = true while awaiting the held chunk write.
    stop();
    await flush();

    // Even if the recorder still reports active, visibilitychange after stoppedHandled must not request a new wake lock.
    FakeRecorder.last!.state = 'recording';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(wakeRequest).toHaveBeenCalledTimes(2);

    // The in-flight lock that resolves after stoppedHandled must be released immediately.
    const lateLock = { released: false, release: async () => void (lateLock.released = true) };
    resolvePendingLock(lateLock);
    await flush();
    expect(lateLock.released).toBe(true);

    releaseChunk();
    await settle();
    expect(locks[0]?.released).toBe(true);
    expect(getRecorderSnapshot().phase).toBe('idle');
  });

  it('guards syncSideEffects when window exists but document is undefined', async () => {
    vi.stubGlobal('document', undefined);
    await startRecording(input(memoryStore()));
    expect(getRecorderSnapshot().phase).toBe('recording');
    stop();
    await settle();
    expect(getRecorderSnapshot().phase).toBe('idle');
  });
});
