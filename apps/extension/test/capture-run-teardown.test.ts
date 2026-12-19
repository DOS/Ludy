// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #9934: bounded stop() teardown without hangs, leak-free getStream() mid-setup cleanup,
// server captureHeartbeat lock release on failed prepareCapture(), and safe pause()/resume() state transitions.
import type { ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '../src/api.ts';
import { startCapture, uploadSaved, type CaptureDeps, type CaptureParams } from '../src/capture-run.ts';

interface FakeTrack {
  enabled: boolean;
  stop: ReturnType<typeof vi.fn<() => void>>;
  addEventListener?: (type: string, listener: () => void) => void;
}

class FakeStream {
  audioTracks: FakeTrack[];
  videoTracks: FakeTrack[];

  constructor(audioTracks: FakeTrack[] = [makeTrack()], videoTracks: FakeTrack[] = []) {
    this.audioTracks = audioTracks;
    this.videoTracks = videoTracks;
  }

  getTracks = (): FakeTrack[] => [...this.audioTracks, ...this.videoTracks];
  getAudioTracks = (): FakeTrack[] => this.audioTracks;
  getVideoTracks = (): FakeTrack[] => this.videoTracks;
}

function makeTrack(): FakeTrack {
  return {
    enabled: true,
    stop: vi.fn<() => void>(),
  };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static isTypeSupported = (): boolean => true;

  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  stopMode: 'microtask' | 'delayed' | 'hang' | 'throw' = 'microtask';
  stopDelayMs = 10;
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor() {
    FakeRecorder.instances.push(this);
  }

  start(): void {
    this.state = 'recording';
  }

  pause(): void {
    this.state = 'paused';
  }

  resume(): void {
    this.state = 'recording';
  }

  stop(): void {
    if (this.stopMode === 'throw') {
      throw new DOMException('Recorder is in an invalid state', 'InvalidStateError');
    }
    if (this.stopMode === 'hang') {
      return;
    }
    this.state = 'inactive';
    if (this.stopMode === 'delayed') {
      setTimeout(() => {
        this.emitChunk('final-delayed');
        this.emit('stop');
      }, this.stopDelayMs);
      return;
    }
    queueMicrotask(() => {
      this.emitChunk('final-chunk');
      this.emit('stop');
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  emitChunk(text: string): void {
    const event = { data: new Blob([text]) };
    this.ondataavailable?.(event);
    this.emit('dataavailable', event);
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function memoryStore(): {
  store: ChunkStore;
  metas: Map<string, RecordingMeta>;
  chunks: Map<string, Blob[]>;
} {
  const metas = new Map<string, RecordingMeta>();
  const chunks = new Map<string, Blob[]>();
  return {
    metas,
    chunks,
    store: {
      put: async (meta) => {
        metas.set(meta.id, meta);
      },
      append: async (id, seq, chunk) => {
        const list = chunks.get(id) ?? [];
        list[seq] = chunk;
        chunks.set(id, list);
      },
      list: async () => [...metas.values()],
      chunks: async (id) => chunks.get(id) ?? [],
      remove: async (id) => {
        metas.delete(id);
        chunks.delete(id);
      },
    },
  };
}

function baseParams(overrides: Partial<CaptureParams> = {}): CaptureParams {
  return {
    address: 'https://api.ludy.vn',
    token: 'crx_test',
    orgId: 'org-1',
    uploads: 'direct',
    title: 'Weekly Sync',
    consentMethod: 'told_at_start',
    consentAgreed: true,
    keepVideo: false,
    liveNotes: false,
    streamId: 'stream-1',
    ...overrides,
  };
}

function makeClient(meetingId: string) {
  const heartbeatCalls: Array<{ meetingId: string; end?: boolean }> = [];
  const stoppedCalls: Array<{ meetingId: string; reason?: string; lengthSeconds: number }> = [];
  const uploaded: Array<{ meetingId: string; lengthSeconds: number; size: number }> = [];

  const client = {
    createMeeting: vi.fn(async () => ({ meetingId })),
    captureHeartbeat: vi.fn(async (input: { meetingId: string; end?: boolean }) => {
      heartbeatCalls.push(input);
      return { open: true };
    }),
    sendLiveChunk: vi.fn(async () => undefined),
    uploadMedia: vi.fn(async (input: { meetingId: string; lengthSeconds: number; file: File }) => {
      uploaded.push({ meetingId: input.meetingId, lengthSeconds: input.lengthSeconds, size: input.file.size });
      return { fileId: 'file-1' };
    }),
    recordingStopped: vi.fn(async (input: { meetingId: string; reason?: string; lengthSeconds: number }) => {
      stoppedCalls.push(input);
    }),
  };

  return { client, heartbeatCalls, stoppedCalls, uploaded };
}

function stubDefaultAudioContext(ctxClose: () => Promise<void>, mixTrack = makeTrack()): void {
  vi.stubGlobal(
    'AudioContext',
    class {
      state = 'running';
      destination = {};
      createMediaStreamDestination = () => ({ stream: new FakeStream([mixTrack]) });
      createMediaStreamSource = () => ({ connect: () => undefined });
      close = ctxClose;
    },
  );
}

afterEach(() => {
  FakeRecorder.instances = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('capture-run bounded stop() teardown (#9934)', () => {
  it('resolves immediately, releases tracks/AudioContext, and uploads buffered chunks when recorder is already inactive without a stop event', async () => {
    const tabTrack = makeTrack();
    const micTrack = makeTrack();
    const mixTrack = makeTrack();
    const ctxClose = vi.fn(async () => undefined);
    let nowMs = 1_000_000;

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext(ctxClose, mixTrack);

    const { store } = memoryStore();
    const { client, heartbeatCalls, uploaded } = makeClient('mtg-stop-inactive');
    const deps: CaptureDeps = {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => nowMs,
    };

    const res = await startCapture(baseParams(), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const mainRec = FakeRecorder.instances[0];
    expect(mainRec).toBeDefined();
    if (!mainRec) throw new Error('missing recorder');

    nowMs += 6_000;
    mainRec.emitChunk('buffered-before-inactive');
    // Simulate Chrome silently transitioning to inactive without emitting 'stop'.
    mainRec.state = 'inactive';

    const stopped = await res.running.stop();
    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-stop-inactive' });
    expect(tabTrack.stop).toHaveBeenCalled();
    expect(micTrack.stop).toHaveBeenCalled();
    expect(mixTrack.stop).toHaveBeenCalled();
    expect(ctxClose).toHaveBeenCalledTimes(1);
    expect(heartbeatCalls).toContainEqual({ meetingId: 'mtg-stop-inactive', end: true });
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]).toMatchObject({ meetingId: 'mtg-stop-inactive', lengthSeconds: 6 });
    expect(uploaded[0]!.size).toBeGreaterThan(0);
  });

  it('resolves immediately, releases tracks/AudioContext, and uploads buffered chunks when recorder.stop() throws synchronously', async () => {
    const tabTrack = makeTrack();
    const micTrack = makeTrack();
    const ctxClose = vi.fn(async () => undefined);
    let nowMs = 2_000_000;

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext(ctxClose);

    const { store } = memoryStore();
    const { client, uploaded } = makeClient('mtg-stop-throws');
    const deps: CaptureDeps = {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => nowMs,
    };

    const res = await startCapture(baseParams(), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const mainRec = FakeRecorder.instances[0];
    if (!mainRec) throw new Error('missing recorder');

    nowMs += 9_000;
    mainRec.emitChunk('buffered-before-throw');
    mainRec.stopMode = 'throw';

    const stopped = await res.running.stop();
    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-stop-throws' });
    expect(tabTrack.stop).toHaveBeenCalled();
    expect(micTrack.stop).toHaveBeenCalled();
    expect(ctxClose).toHaveBeenCalledTimes(1);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]).toMatchObject({ meetingId: 'mtg-stop-throws', lengthSeconds: 9 });
  });

  it('races a missing stop event against bounded stopTimeoutMs, releases tracks/AudioContext, uploads buffered chunks, and ignores late chunks', async () => {
    vi.useFakeTimers();
    const tabTrack = makeTrack();
    const micTrack = makeTrack();
    const ctxClose = vi.fn(async () => undefined);
    let nowMs = 3_000_000;

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext(ctxClose);

    const { store, metas } = memoryStore();
    const { client, uploaded } = makeClient('mtg-stop-timeout');
    const deps: CaptureDeps = {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => nowMs,
      stopTimeoutMs: 5_000,
    };

    const res = await startCapture(baseParams(), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const mainRec = FakeRecorder.instances[0];
    if (!mainRec) throw new Error('missing recorder');

    nowMs += 11_000;
    mainRec.emitChunk('buffered-before-hang');
    await flushMicrotasks();
    mainRec.stopMode = 'hang';

    const stopPromise = res.running.stop();
    await flushMicrotasks();
    expect(client.captureHeartbeat).toHaveBeenCalledWith({ meetingId: 'mtg-stop-timeout', end: true });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(tabTrack.stop).not.toHaveBeenCalled();
    expect(uploaded).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    const stopped = await stopPromise;

    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-stop-timeout' });
    expect(tabTrack.stop).toHaveBeenCalled();
    expect(micTrack.stop).toHaveBeenCalled();
    expect(ctxClose).toHaveBeenCalledTimes(1);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]).toMatchObject({ meetingId: 'mtg-stop-timeout', lengthSeconds: 11 });
    expect(vi.getTimerCount()).toBe(0);

    // Late dataavailable after teardown must not resurrect a removed recording in store.
    mainRec.emitChunk('late-ghost-chunk');
    await flushMicrotasks();
    expect([...metas.values()]).toEqual([]);
  });

  it('clears the teardown timeout immediately when stop event fires before the deadline', async () => {
    vi.useFakeTimers();
    const ctxClose = vi.fn(async () => undefined);

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext(ctxClose);

    const { store } = memoryStore();
    const { client } = makeClient('mtg-stop-fast');
    const deps: CaptureDeps = {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 4_000_000,
      stopTimeoutMs: 5_000,
    };

    const res = await startCapture(baseParams(), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const mainRec = FakeRecorder.instances[0];
    if (!mainRec) throw new Error('missing recorder');
    mainRec.stopMode = 'delayed';
    mainRec.stopDelayMs = 15;

    const stopPromise = res.running.stop();
    await flushMicrotasks();
    // Both the 15 ms delayed stop timer and the 5_000 ms teardown guard timer are armed.
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(15);
    const stopped = await stopPromise;

    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-stop-fast' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('capture-run leak-free getStream() mid-setup cleanup (#9934)', () => {
  it('stops acquired tab tracks when getMicStream() rejects', async () => {
    const tabAudio = makeTrack();
    const tabVideo = makeTrack();
    const { client } = makeClient('mtg-never');

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);

    const res = await startCapture(baseParams({ keepVideo: true }), {
      store: memoryStore().store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabAudio], [tabVideo]) as unknown as MediaStream,
      getMicStream: async () => {
        throw new Error('mic setup error');
      },
      now: () => 1_000_000,
    });

    expect(res).toEqual({ ok: false, reason: 'device' });
    expect(tabAudio.stop).toHaveBeenCalledTimes(1);
    expect(tabVideo.stop).toHaveBeenCalledTimes(1);
    expect(client.createMeeting).not.toHaveBeenCalled();
  });

  it('stops acquired tab and mic tracks when new AudioContext() throws', async () => {
    const tabTrack = makeTrack();
    const micTrack = makeTrack();
    const { client } = makeClient('mtg-never');

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          throw new Error('AudioContext constructor failed');
        }
      },
    );

    const res = await startCapture(baseParams(), {
      store: memoryStore().store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => 1_000_000,
    });

    expect(res).toEqual({ ok: false, reason: 'device' });
    expect(tabTrack.stop).toHaveBeenCalledTimes(1);
    expect(micTrack.stop).toHaveBeenCalledTimes(1);
    expect(client.createMeeting).not.toHaveBeenCalled();
  });

  it('stops tab/mic tracks and closes AudioContext when createMediaStreamDestination() throws', async () => {
    const tabTrack = makeTrack();
    const micTrack = makeTrack();
    const ctxClose = vi.fn(async () => undefined);
    const { client } = makeClient('mtg-never');

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    vi.stubGlobal(
      'AudioContext',
      class {
        state = 'running';
        destination = {};
        createMediaStreamDestination = () => {
          throw new Error('createMediaStreamDestination failed');
        };
        close = ctxClose;
      },
    );

    const res = await startCapture(baseParams(), {
      store: memoryStore().store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => 1_000_000,
    });

    expect(res).toEqual({ ok: false, reason: 'device' });
    expect(tabTrack.stop).toHaveBeenCalledTimes(1);
    expect(micTrack.stop).toHaveBeenCalledTimes(1);
    expect(ctxClose).toHaveBeenCalledTimes(1);
    expect(client.createMeeting).not.toHaveBeenCalled();
  });

  it('stops tab/mic/mix tracks and closes AudioContext when createMediaStreamSource() throws for tab or mic', async () => {
    for (const failOnCall of [1, 2] as const) {
      const tabTrack = makeTrack();
      const micTrack = makeTrack();
      const mixTrack = makeTrack();
      const ctxClose = vi.fn(async () => {
        throw new Error('close rejected');
      });
      const { client } = makeClient('mtg-never');
      let sourceCalls = 0;

      vi.stubGlobal('MediaRecorder', FakeRecorder);
      vi.stubGlobal('MediaStream', FakeStream);
      vi.stubGlobal(
        'AudioContext',
        class {
          state = 'running';
          destination = {};
          createMediaStreamDestination = () => ({ stream: new FakeStream([mixTrack]) });
          createMediaStreamSource = () => {
            sourceCalls += 1;
            if (sourceCalls === failOnCall) {
              throw new Error(`createMediaStreamSource failed on call ${failOnCall}`);
            }
            return { connect: () => undefined };
          };
          close = ctxClose;
        },
      );

      const res = await startCapture(baseParams(), {
        store: memoryStore().store,
        client: () => client as unknown as Client,
        getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
        getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
        now: () => 1_000_000,
      });

      expect(res).toEqual({ ok: false, reason: 'device' });
      expect(tabTrack.stop).toHaveBeenCalledTimes(1);
      expect(micTrack.stop).toHaveBeenCalledTimes(1);
      expect(mixTrack.stop).toHaveBeenCalledTimes(1);
      expect(ctxClose).toHaveBeenCalledTimes(1);
      expect(client.createMeeting).not.toHaveBeenCalled();
    }
  });
});

describe('capture-run server heartbeat lock release on prepareCapture() failure after createMeeting() (#9934)', () => {
  it('releases captureHeartbeat lock alongside recordingStopped when makeRecorder fails after createMeeting()', async () => {
    const tabTrack = makeTrack();
    const micTrack = makeTrack();
    const ctxClose = vi.fn(async () => undefined);

    class ThrowingCtorRecorder {
      static isTypeSupported = (): boolean => true;
      constructor() {
        throw new Error('MediaRecorder unsupported');
      }
    }

    vi.stubGlobal('MediaRecorder', ThrowingCtorRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext(ctxClose);

    const { client, heartbeatCalls, stoppedCalls } = makeClient('mtg-make-recorder-fail');
    const res = await startCapture(baseParams(), {
      store: memoryStore().store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => 1_000_000,
    });

    expect(res).toEqual({ ok: false, reason: 'setup' });
    expect(tabTrack.stop).toHaveBeenCalled();
    expect(micTrack.stop).toHaveBeenCalled();
    expect(ctxClose).toHaveBeenCalledTimes(1);
    expect(heartbeatCalls).toEqual([{ meetingId: 'mtg-make-recorder-fail', end: true }]);
    expect(stoppedCalls).toEqual([{ meetingId: 'mtg-make-recorder-fail', reason: 'unknown', lengthSeconds: 0 }]);
  });

  it('releases captureHeartbeat lock alongside recordingStopped when begin() fails after createMeeting(), even if captureHeartbeat rejects', async () => {
    const tabTrack = makeTrack();
    const micTrack = makeTrack();
    const ctxClose = vi.fn(async () => undefined);

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext(ctxClose);

    const { store } = memoryStore();
    const { client, stoppedCalls } = makeClient('mtg-begin-fail');
    client.captureHeartbeat.mockRejectedValueOnce(new Error('network offline'));

    const res = await startCapture(baseParams(), {
      store: {
        ...store,
        put: async () => {
          throw new Error('QuotaExceededError');
        },
      },
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => 1_000_000,
    });

    expect(res).toEqual({ ok: false, reason: 'setup' });
    expect(tabTrack.stop).toHaveBeenCalled();
    expect(micTrack.stop).toHaveBeenCalled();
    expect(ctxClose).toHaveBeenCalledTimes(1);
    expect(client.captureHeartbeat).toHaveBeenCalledWith({ meetingId: 'mtg-begin-fail', end: true });
    expect(stoppedCalls).toEqual([{ meetingId: 'mtg-begin-fail', reason: 'unknown', lengthSeconds: 0 }]);
  });
});

describe('capture-run pause()/resume() hardening against InvalidStateError and stopRequested races (#9934)', () => {
  it('keeps paused, micTracks, live recorder, and clock synchronized when recorder.pause() or recorder.resume() throws InvalidStateError', async () => {
    const micTrack = makeTrack();
    const ctxClose = vi.fn(async () => undefined);
    let nowMs = 5_000_000;

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext(ctxClose);

    const { store } = memoryStore();
    const { client } = makeClient('mtg-pause-resume-err');
    const deps: CaptureDeps = {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => nowMs,
    };

    const res = await startCapture(baseParams({ liveNotes: true }), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const [mainRec, liveRec] = FakeRecorder.instances;
    if (!mainRec || !liveRec) throw new Error('missing main or live recorder');

    nowMs += 10_000;
    expect(res.running.elapsedMs()).toBe(10_000);

    // 1. recorder.pause() throws InvalidStateError while staying 'recording'.
    const origPause = mainRec.pause.bind(mainRec);
    mainRec.pause = () => {
      throw new DOMException('cannot pause now', 'InvalidStateError');
    };
    await expect(res.running.pause!()).rejects.toThrow('cannot pause now');
    expect(res.running.isPaused!()).toBe(false);
    expect(micTrack.enabled).toBe(true);
    expect(liveRec.state).toBe('recording');

    // Elapsed clock must keep advancing (not frozen).
    nowMs += 5_000;
    expect(res.running.elapsedMs()).toBe(15_000);

    // 2. Retry pause once recorder.pause() succeeds.
    mainRec.pause = origPause;
    const pausedRes = await res.running.pause!();
    expect(pausedRes).toEqual({ paused: true, elapsedMs: 15_000 });
    expect(res.running.isPaused!()).toBe(true);
    expect(micTrack.enabled).toBe(false);
    expect(liveRec.state).toBe('paused');

    nowMs += 30_000;
    expect(res.running.elapsedMs()).toBe(15_000);

    // 3. recorder.resume() throws InvalidStateError while staying 'paused'.
    const origResume = mainRec.resume.bind(mainRec);
    mainRec.resume = () => {
      throw new DOMException('cannot resume now', 'InvalidStateError');
    };
    await expect(res.running.resume!()).rejects.toThrow('cannot resume now');
    expect(res.running.isPaused!()).toBe(true);
    expect(micTrack.enabled).toBe(false);
    expect(liveRec.state).toBe('paused');

    nowMs += 10_000;
    expect(res.running.elapsedMs()).toBe(15_000);

    // 4. Retry resume once recorder.resume() succeeds -> clock and mic resume cleanly.
    mainRec.resume = origResume;
    const resumedRes = await res.running.resume!();
    expect(resumedRes).toEqual({ paused: false, elapsedMs: 15_000, resumedAt: nowMs });
    expect(res.running.isPaused!()).toBe(false);
    expect(micTrack.enabled).toBe(true);
    expect(liveRec.state).toBe('recording');

    nowMs += 7_000;
    expect(res.running.elapsedMs()).toBe(22_000);

    await res.running.stop();
  });

  it('reconciles cleanly without throwing when recorder transitions to inactive inside pause() or resume()', async () => {
    const micTrack = makeTrack();
    const ctxClose = vi.fn(async () => undefined);
    let nowMs = 6_000_000;

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext(ctxClose);

    // Sub-case A: recorder becomes inactive inside pause() and throws.
    const { store: storeA } = memoryStore();
    const { client: clientA } = makeClient('mtg-pause-inactive');
    const resA = await startCapture(baseParams(), {
      store: storeA,
      client: () => clientA as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => nowMs,
    });
    expect(resA.ok).toBe(true);
    if (!resA.ok) throw new Error('expected startCapture to succeed');
    const recA = FakeRecorder.instances[0];
    if (!recA) throw new Error('missing recorder A');

    nowMs += 10_000;
    recA.pause = () => {
      recA.state = 'inactive';
      throw new DOMException('already inactive', 'InvalidStateError');
    };
    const pauseReconciled = await resA.running.pause!();
    expect(pauseReconciled).toEqual({ paused: false, elapsedMs: 10_000 });
    expect(resA.running.isPaused!()).toBe(false);
    expect(micTrack.enabled).toBe(true);
    await resA.running.stop();

    // Sub-case B: recorder becomes inactive inside resume() and throws.
    FakeRecorder.instances = [];
    const { store: storeB } = memoryStore();
    const { client: clientB } = makeClient('mtg-resume-inactive');
    const resB = await startCapture(baseParams(), {
      store: storeB,
      client: () => clientB as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => new FakeStream([makeTrack()]) as unknown as MediaStream,
      now: () => nowMs,
    });
    expect(resB.ok).toBe(true);
    if (!resB.ok) throw new Error('expected startCapture to succeed');
    const recB = FakeRecorder.instances[0];
    if (!recB) throw new Error('missing recorder B');

    nowMs += 8_000;
    await resB.running.pause!();
    nowMs += 5_000;
    recB.resume = () => {
      recB.state = 'inactive';
      throw new DOMException('already inactive', 'InvalidStateError');
    };
    const resumeReconciled = await resB.running.resume!();
    expect(resumeReconciled).toEqual({ paused: false, elapsedMs: 8_000, resumedAt: nowMs });
    expect(resB.running.isPaused!()).toBe(false);
    await resB.running.stop();
  });

  it('guards pause() and resume() cleanly when stop() is requested while awaiting activeWriter.touch()', async () => {
    const ctxClose = vi.fn(async () => undefined);
    let nowMs = 7_000_000;

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext(ctxClose);

    const { store } = memoryStore();
    let putCount = 0;
    let releaseTouch!: () => void;
    let touchStarted!: () => void;
    const touchReady = new Promise<void>((resolve) => {
      touchStarted = resolve;
    });

    const gatedStore: ChunkStore = {
      ...store,
      put: async (meta) => {
        putCount += 1;
        if (meta.elapsedMs === 7_000 && meta.stopped === undefined) {
          touchStarted();
          await new Promise<void>((resolve) => {
            releaseTouch = resolve;
          });
        }
        await store.put(meta);
      },
    };

    const { client } = makeClient('mtg-pause-stop-race');
    const res = await startCapture(baseParams(), {
      store: gatedStore,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => new FakeStream([makeTrack()]) as unknown as MediaStream,
      now: () => nowMs,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const mainRec = FakeRecorder.instances[0];
    if (!mainRec) throw new Error('missing recorder');

    nowMs += 4_000;
    mainRec.emitChunk('chunk-before-pause-race');
    await vi.waitFor(() => expect(putCount).toBe(2));

    nowMs += 3_000;
    const pausePromise = res.running.pause!();
    await touchReady;

    // Stop begins while pause() is still awaiting activeWriter.touch().
    const stopPromise = res.running.stop();
    const resumeDuringStop = await res.running.resume!();
    expect(resumeDuringStop).toEqual({ paused: false, elapsedMs: 7_000, resumedAt: nowMs });
    expect(mainRec.state).toBe('paused');

    releaseTouch();
    const pauseResult = await pausePromise;
    expect(pauseResult).toEqual({ paused: false, elapsedMs: 7_000 });
    expect(res.running.isPaused!()).toBe(false);

    const stopResult = await stopPromise;
    expect(stopResult).toEqual({ uploaded: true, meetingId: 'mtg-pause-stop-race' });
  });
});

describe('capture-run post-upload IDB cleanup isolation and empty-mic fallback (#9996)', () => {
  it('returns { ok: true } and does not call reportEnded when store.remove() rejects after uploadMedia() resolves', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { store } = memoryStore();
    const meta: RecordingMeta = {
      id: 'rec-idb-cleanup-fail',
      scope: 'org-1',
      meetingId: 'mtg-idb-cleanup-fail',
      title: 'Sales Demo',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: 1_700_000_000_000,
      elapsedMs: 12_000,
      chunkCount: 1,
      updatedAt: 1_700_000_012_000,
      stopped: 'user',
    };
    await store.put(meta);
    await store.append(meta.id, 0, new Blob(['audio-payload'], { type: 'audio/webm' }));

    const removeMock = vi.fn(async () => {
      throw Object.assign(new Error('secret-idb-detail'), { name: 'AbortError' });
    });
    const failingRemoveStore: ChunkStore = {
      ...store,
      remove: removeMock,
    };

    const { client, stoppedCalls, uploaded } = makeClient(meta.meetingId);
    const result = await uploadSaved({ store: failingRemoveStore }, client as unknown as Client, 'direct', meta);

    expect(result).toEqual({ ok: true });
    expect(uploaded).toHaveLength(1);
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(removeMock).toHaveBeenCalledWith(meta.id);
    expect(client.recordingStopped).not.toHaveBeenCalled();
    expect(stoppedCalls).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain('AbortError');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-idb-detail');
  });

  it('degrades cleanly to micMissing: true and continues tab capture when getMicStream() returns a 0-audio-track MediaStream', async () => {
    const tabTrack = makeTrack();
    const strayMicNonAudioTrack = makeTrack();
    const mixTrack = makeTrack();
    const ctxClose = vi.fn(async () => undefined);
    const sourceStreams: FakeStream[] = [];
    let nowMs = 8_000_000;

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    vi.stubGlobal(
      'AudioContext',
      class {
        state = 'running';
        destination = {};
        createMediaStreamDestination = () => ({ stream: new FakeStream([mixTrack]) });
        createMediaStreamSource = (s: FakeStream) => {
          sourceStreams.push(s);
          if (s.getAudioTracks().length === 0) {
            throw new DOMException('MediaStream has no audio track', 'InvalidStateError');
          }
          return { connect: () => undefined };
        };
        close = ctxClose;
      },
    );

    const tabStream = new FakeStream([tabTrack]);
    const emptyMicStream = new FakeStream([], [strayMicNonAudioTrack]);
    const { store } = memoryStore();
    const { client, uploaded } = makeClient('mtg-empty-mic');

    const res = await startCapture(baseParams(), {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => tabStream as unknown as MediaStream,
      getMicStream: async () => emptyMicStream as unknown as MediaStream,
      now: () => nowMs,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed with 0-track mic');
    expect(res.running.micMissing).toBe(true);
    expect(strayMicNonAudioTrack.stop).toHaveBeenCalledTimes(1);
    expect(sourceStreams).toEqual([tabStream]);

    const mainRec = FakeRecorder.instances[0];
    if (!mainRec) throw new Error('missing recorder');
    nowMs += 5_000;
    mainRec.emitChunk('tab-only-audio');

    const stopped = await res.running.stop();
    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-empty-mic' });
    expect(uploaded).toHaveLength(1);
    expect(tabTrack.stop).toHaveBeenCalled();
    expect(ctxClose).toHaveBeenCalledTimes(1);
  });
});
