// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for packages/meeting-recorder/src/live.ts (#10897): bounded retry/backoff/queue/timer options,
// isolated error classification and full 4xx permanence, strict blob.size validation, safe options.now() clock and
// post-abandon/halt pause/resume guards, and resilient createBrowserLiveRecorder behavior.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LIVE_TIMESLICE_MS,
  createBrowserLiveRecorder,
  createLiveSender,
  isPermanentLiveError,
  startLiveCapture,
  type LiveMediaRecorder,
  type LivePiece,
} from '../src/index.ts';

const blob = (text = 'x') => new Blob([text]);
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function makeFakeRecorder() {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  let pauseCalls = 0;
  let resumeCalls = 0;
  let stopCalls = 0;
  const recorder = {
    state: 'inactive',
    started: null as number | null,
    get pauseCalls() {
      return pauseCalls;
    },
    get resumeCalls() {
      return resumeCalls;
    },
    get stopCalls() {
      return stopCalls;
    },
    start(timeslice?: number) {
      recorder.state = 'recording';
      recorder.started = timeslice ?? null;
    },
    stop() {
      stopCalls += 1;
      recorder.state = 'inactive';
      queueMicrotask(() => {
        recorder.emit('dataavailable', { data: new Blob(['last']) });
        recorder.emit('stop', {});
      });
    },
    pause() {
      pauseCalls += 1;
      recorder.state = 'paused';
    },
    resume() {
      resumeCalls += 1;
      recorder.state = 'recording';
    },
    addEventListener(type: string, listener: (event: unknown) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    emit(type: string, event: unknown) {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
  return recorder satisfies LiveMediaRecorder & Record<string, unknown>;
}

describe('isPermanentLiveError hardening (#10897)', () => {
  it('treats all finite integer 4xx statuses except 408 and 429 as permanent and catches throwing status getters', () => {
    for (const status of [400, 401, 403, 404, 405, 409, 410, 413, 414, 415, 422, 451, 499]) {
      expect(isPermanentLiveError({ status })).toBe(true);
    }

    for (const status of [200, 399, 408, 429, 500, 502, 503, 504, 400.5, 404.1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isPermanentLiveError({ status })).toBe(false);
    }

    expect(isPermanentLiveError({ status: '404' })).toBe(false);
    expect(isPermanentLiveError(null)).toBe(false);
    expect(isPermanentLiveError(undefined)).toBe(false);
    expect(isPermanentLiveError('404')).toBe(false);
    expect(isPermanentLiveError(404)).toBe(false);

    const throwingStatusError = Object.defineProperty({}, 'status', {
      get() {
        throw new Error('status getter failed');
      },
    });
    expect(isPermanentLiveError(throwingStatusError)).toBe(false);
  });

  it('stops permanently on 405/410/415/451 while retrying transient 408/429 responses', async () => {
    for (const status of [405, 410, 415, 451]) {
      let attempts = 0;
      const sender = createLiveSender({
        maxRetries: 3,
        sleep: async () => undefined,
        send: async () => {
          attempts += 1;
          throw Object.assign(new Error(`HTTP ${status}`), { status });
        },
      });
      sender.push(blob('a'), 15_000);
      sender.push(blob('b'), 15_000);
      await sender.finish({ timeoutMs: 2_000 });
      expect(attempts).toBe(1);
      expect(sender.status()).toEqual({ sent: 0, dropped: 2, stopped: true });
    }

    for (const status of [408, 429]) {
      let attempts = 0;
      const sender = createLiveSender({
        maxRetries: 2,
        sleep: async () => undefined,
        send: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error(`HTTP ${status}`), { status });
          }
        },
      });
      sender.push(blob('ok'), 15_000);
      await sender.finish({ timeoutMs: 2_000 });
      expect(attempts).toBe(2);
      expect(sender.status()).toEqual({ sent: 1, dropped: 0, stopped: true });
    }
  });
});

describe('createLiveSender error classifier isolation (#10897)', () => {
  it('isolates a throwing isPermanent callback without stranding queued pieces or hanging finish()', async () => {
    const sentSeqs: number[] = [];
    let seq0Attempts = 0;
    const sender = createLiveSender({
      maxRetries: 1,
      sleep: async () => undefined,
      isPermanent: () => {
        throw new Error('classifier crashed');
      },
      send: async (piece) => {
        if (piece.seq === 0) {
          seq0Attempts += 1;
          throw new Error('transient network failure');
        }
        sentSeqs.push(piece.seq);
      },
    });

    sender.push(blob('a'), 15_000);
    sender.push(blob('b'), 15_000);
    sender.push(blob('c'), 15_000);

    await sender.finish({ timeoutMs: 5_000 });

    expect(seq0Attempts).toBe(2);
    expect(sentSeqs).toEqual([1, 2]);
    expect(sender.status()).toEqual({ sent: 2, dropped: 1, stopped: true });
  });

  it('isolates hostile error objects with throwing .status getters without stranding the queue', async () => {
    const sentSeqs: number[] = [];
    let seq0Attempts = 0;
    const hostileError = Object.defineProperty(new Error('hostile'), 'status', {
      get() {
        throw new Error('getter explosion');
      },
    });
    const sender = createLiveSender({
      maxRetries: 1,
      sleep: async () => undefined,
      send: async (piece) => {
        if (piece.seq === 0) {
          seq0Attempts += 1;
          throw hostileError;
        }
        sentSeqs.push(piece.seq);
      },
    });

    sender.push(blob('a'), 15_000);
    sender.push(blob('b'), 15_000);

    await sender.finish({ timeoutMs: 5_000 });

    expect(seq0Attempts).toBe(2);
    expect(sentSeqs).toEqual([1]);
    expect(sender.status()).toEqual({ sent: 1, dropped: 1, stopped: true });
  });
});

describe('createLiveSender bounded options and backoff (#10897)', () => {
  it('normalizes non-finite, negative, and zero maxQueue values safely', async () => {
    for (const invalidQueue of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      let releaseFirst!: () => void;
      const sentSeqs: number[] = [];
      const sender = createLiveSender({
        maxQueue: invalidQueue,
        sleep: async () => undefined,
        send: async (piece) => {
          if (piece.seq === 0) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          sentSeqs.push(piece.seq);
        },
      });

      for (let i = 0; i < 11; i += 1) {
        sender.push(blob(String(i)), 15_000);
      }
      releaseFirst();
      await sender.finish({ timeoutMs: 2_000 });

      expect(sentSeqs).toEqual([0, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(sender.status()).toEqual({ sent: 9, dropped: 2, stopped: true });
    }

    for (const smallQueue of [-5, 0, 0.5]) {
      let releaseFirst!: () => void;
      const sentSeqs: number[] = [];
      const sender = createLiveSender({
        maxQueue: smallQueue,
        sleep: async () => undefined,
        send: async (piece) => {
          if (piece.seq === 0) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          sentSeqs.push(piece.seq);
        },
      });

      sender.push(blob('0'), 15_000);
      sender.push(blob('1'), 15_000);
      sender.push(blob('2'), 15_000);
      sender.push(blob('3'), 15_000);
      releaseFirst();
      await sender.finish({ timeoutMs: 2_000 });

      expect(sentSeqs).toEqual([0, 3]);
      expect(sender.status()).toEqual({ sent: 2, dropped: 2, stopped: true });
    }
  });

  it('normalizes maxRetries and baseDelayMs and caps exponential backoff at 300_000 ms', async () => {
    let negAttempts = 0;
    const negSender = createLiveSender({
      maxRetries: -3,
      sleep: async () => undefined,
      send: async () => {
        negAttempts += 1;
        throw new Error('offline');
      },
    });
    negSender.push(blob('a'), 15_000);
    await negSender.finish({ timeoutMs: 2_000 });
    expect(negAttempts).toBe(1);
    expect(negSender.status()).toEqual({ sent: 0, dropped: 1, stopped: true });

    const fallbackDelays: number[] = [];
    let fallbackAttempts = 0;
    const fallbackSender = createLiveSender({
      maxRetries: Number.NaN,
      baseDelayMs: Number.POSITIVE_INFINITY,
      sleep: async (ms) => {
        fallbackDelays.push(ms);
      },
      send: async () => {
        fallbackAttempts += 1;
        throw new Error('offline');
      },
    });
    fallbackSender.push(blob('a'), 15_000);
    await fallbackSender.finish({ timeoutMs: 2_000 });
    expect(fallbackAttempts).toBe(4);
    expect(fallbackDelays).toEqual([1000, 2000, 4000]);

    const cappedDelays: number[] = [];
    let cappedAttempts = 0;
    const cappedSender = createLiveSender({
      maxRetries: 50,
      baseDelayMs: 60_000,
      sleep: async (ms) => {
        cappedDelays.push(ms);
      },
      send: async () => {
        cappedAttempts += 1;
        throw new Error('offline');
      },
    });
    cappedSender.push(blob('a'), 15_000);
    await cappedSender.finish({ timeoutMs: 2_000 });
    expect(cappedAttempts).toBe(21);
    expect(cappedDelays.slice(0, 5)).toEqual([60_000, 120_000, 240_000, 300_000, 300_000]);
    expect(cappedDelays.every((delay) => Number.isFinite(delay) && delay >= 0 && delay <= 300_000)).toBe(true);

    const overflowDelays: number[] = [];
    const overflowSender = createLiveSender({
      maxRetries: 2,
      baseDelayMs: 3_000_000_000,
      sleep: async (ms) => {
        overflowDelays.push(ms);
      },
      send: async () => {
        throw new Error('offline');
      },
    });
    overflowSender.push(blob('a'), 15_000);
    await overflowSender.finish({ timeoutMs: 2_000 });
    expect(overflowDelays).toEqual([300_000, 300_000]);

    const zeroDelays: number[] = [];
    const zeroSender = createLiveSender({
      maxRetries: 2,
      baseDelayMs: -100,
      sleep: async (ms) => {
        zeroDelays.push(ms);
      },
      send: async () => {
        throw new Error('offline');
      },
    });
    zeroSender.push(blob('a'), 15_000);
    await zeroSender.finish({ timeoutMs: 2_000 });
    expect(zeroDelays).toEqual([0, 0]);
  });

  it('normalizes NaN, Infinity, negative, nullish, and oversized finish({ timeoutMs }) safely', async () => {
    vi.useFakeTimers();
    try {
      let releaseNan!: () => void;
      const nanSender = createLiveSender({
        send: async () => {
          await new Promise<void>((resolve) => {
            releaseNan = resolve;
          });
        },
      });
      nanSender.push(blob('a'), 5_000);
      await Promise.resolve();

      let nanSettled = false;
      const nanFinish = nanSender.finish({ timeoutMs: Number.NaN }).then(() => {
        nanSettled = true;
      });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(nanSettled).toBe(false);
      releaseNan();
      await nanFinish;
      expect(nanSettled).toBe(true);
      expect(nanSender.status()).toEqual({ sent: 1, dropped: 0, stopped: true });
      expect(vi.getTimerCount()).toBe(0);

      const infSender = createLiveSender({
        send: () => new Promise<void>(() => undefined),
      });
      infSender.push(blob('a'), 5_000);
      await Promise.resolve();

      let infSettled = false;
      const infFinish = infSender.finish({ timeoutMs: Number.POSITIVE_INFINITY }).then(() => {
        infSettled = true;
      });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(infSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await infFinish;
      expect(infSettled).toBe(true);
      expect(infSender.status().stopped).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      const negSender = createLiveSender({
        send: () => new Promise<void>(() => undefined),
      });
      negSender.push(blob('a'), 5_000);
      await Promise.resolve();

      const negFinish = negSender.finish({ timeoutMs: -50 });
      expect(negSender.status().stopped).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await expect(negFinish).resolves.toBeUndefined();

      const maxSender = createLiveSender({
        send: () => new Promise<void>(() => undefined),
      });
      maxSender.push(blob('a'), 5_000);
      await Promise.resolve();

      let maxSettled = false;
      const maxFinish = maxSender.finish({ timeoutMs: 3_000_000_000 }).then(() => {
        maxSettled = true;
      });
      await vi.advanceTimersByTimeAsync(299_999);
      expect(maxSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await maxFinish;
      expect(maxSettled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      const nullOptsSender = createLiveSender({ send: () => Promise.resolve() });
      await expect(nullOptsSender.finish(null as unknown as undefined)).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createLiveSender.push() strict blob.size guard (#10897)', () => {
  it('rejects nullish, zero, negative, NaN, infinite, non-number, and throwing blob sizes without advancing nextSeq', async () => {
    const received: LivePiece[] = [];
    const sender = createLiveSender({
      sleep: async () => undefined,
      send: async (piece) => {
        received.push(piece);
      },
    });

    const throwingSizeBlob = Object.defineProperty({}, 'size', {
      get() {
        throw new Error('size getter failed');
      },
    });

    sender.push(null as unknown as Blob, 15_000);
    sender.push(undefined as unknown as Blob, 15_000);
    sender.push('not-a-blob' as unknown as Blob, 15_000);
    sender.push({} as unknown as Blob, 15_000);
    sender.push(new Blob([]), 15_000);
    sender.push({ size: 0 } as unknown as Blob, 15_000);
    sender.push({ size: -1 } as unknown as Blob, 15_000);
    sender.push({ size: Number.NaN } as unknown as Blob, 15_000);
    sender.push({ size: Number.POSITIVE_INFINITY } as unknown as Blob, 15_000);
    sender.push({ size: Number.NEGATIVE_INFINITY } as unknown as Blob, 15_000);
    sender.push({ size: '12' } as unknown as Blob, 15_000);
    sender.push(throwingSizeBlob as unknown as Blob, 15_000);

    sender.push(blob('valid'), 15_000);
    await sender.finish({ timeoutMs: 2_000 });

    expect(received).toHaveLength(1);
    expect(received[0]?.seq).toBe(0);
    expect(sender.status()).toEqual({ sent: 1, dropped: 0, stopped: true });
  });
});

describe('startLiveCapture timer bounds, safe clock, and lifecycle guards (#10897)', () => {
  it('sanitizes and clamps timesliceMs to safe finite bounds', () => {
    const cases: Array<[number | undefined, number]> = [
      [undefined, LIVE_TIMESLICE_MS],
      [Number.NaN, LIVE_TIMESLICE_MS],
      [Number.POSITIVE_INFINITY, LIVE_TIMESLICE_MS],
      [Number.NEGATIVE_INFINITY, LIVE_TIMESLICE_MS],
      [-500, 1_000],
      [0, 1_000],
      [250, 1_000],
      [5_000, 5_000],
      [500_000, 120_000],
      [3_000_000_000, 120_000],
    ];

    for (const [timesliceMs, expected] of cases) {
      const recorder = makeFakeRecorder();
      const capture = startLiveCapture({
        enabled: true,
        makeRecorder: () => recorder,
        send: () => Promise.resolve(),
        now: () => 0,
        ...(timesliceMs !== undefined ? { timesliceMs } : {}),
      });
      expect(capture).not.toBeNull();
      expect(recorder.started).toBe(expected);
      capture?.abandon();
    }
  });

  it('sanitizes and clamps stopGraceMs without 32-bit timer overflow', async () => {
    vi.useFakeTimers();
    try {
      const makeHangingRecorder = () => {
        const recorder = makeFakeRecorder();
        recorder.stop = () => {
          recorder.state = 'inactive';
        };
        return recorder;
      };

      // NaN falls back to 5_000 ms.
      const nanCapture = startLiveCapture({
        enabled: true,
        makeRecorder: makeHangingRecorder,
        send: () => Promise.resolve(),
        now: () => 0,
        stopGraceMs: Number.NaN,
      })!;
      let nanDone = false;
      const nanHalt = nanCapture.halt().then(() => {
        nanDone = true;
      });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(nanDone).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await nanHalt;
      expect(nanDone).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Negative clamps to 0 and resolves immediately with zero timers.
      const negCapture = startLiveCapture({
        enabled: true,
        makeRecorder: makeHangingRecorder,
        send: () => Promise.resolve(),
        now: () => 0,
        stopGraceMs: -100,
      })!;
      const negHalt = negCapture.halt();
      expect(vi.getTimerCount()).toBe(0);
      await expect(negHalt).resolves.toBeUndefined();

      // Oversized value clamps to 60_000 ms instead of wrapping 32-bit setTimeout.
      const bigCapture = startLiveCapture({
        enabled: true,
        makeRecorder: makeHangingRecorder,
        send: () => Promise.resolve(),
        now: () => 0,
        stopGraceMs: 3_000_000_000,
      })!;
      let bigDone = false;
      const bigHalt = bigCapture.halt().then(() => {
        bigDone = true;
      });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(bigDone).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await bigHalt;
      expect(bigDone).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('guards options.now() against throws and non-finite values on start, pause, resume, and chunks without NaN poisoning', async () => {
    // Throwing initial clock does not throw or leak sender even when live.start() also throws.
    const brokenRecorder = makeFakeRecorder();
    brokenRecorder.start = () => {
      throw new Error('start failed');
    };
    expect(() =>
      startLiveCapture({
        enabled: true,
        makeRecorder: () => brokenRecorder,
        send: () => Promise.resolve(),
        now: () => {
          throw new Error('clock broken at startup');
        },
      }),
    ).not.toThrow();
    expect(
      startLiveCapture({
        enabled: true,
        makeRecorder: () => brokenRecorder,
        send: () => Promise.resolve(),
        now: () => {
          throw new Error('clock broken at startup');
        },
      }),
    ).toBeNull();

    // Throwing/NaN initial and mid-capture clock recovers cleanly without poisoning banked duration.
    const recorder = makeFakeRecorder();
    const sent: LivePiece[] = [];
    let clockMode: 'throw' | 'nan' | 'inf' | 'finite' = 'throw';
    let currentTime = 10_000;
    const live = startLiveCapture({
      enabled: true,
      makeRecorder: () => recorder,
      send: (piece) => {
        sent.push(piece);
        return Promise.resolve();
      },
      now: () => {
        if (clockMode === 'throw') throw new Error('clock error');
        if (clockMode === 'nan') return Number.NaN;
        if (clockMode === 'inf') return Number.POSITIVE_INFINITY;
        return currentTime;
      },
    })!;
    expect(live).not.toBeNull();

    // First chunk while clock recovers to 10_000: anchored cleanly, lengthSeconds = 1 (never NaN).
    clockMode = 'finite';
    recorder.emit('dataavailable', { data: blob('chunk-0') });

    // Record 10 s on a valid clock.
    currentTime = 20_000;
    recorder.emit('dataavailable', { data: blob('chunk-1') });

    // Invalid blob events must not consume banked duration or enqueue pieces.
    currentTime = 25_000;
    recorder.emit('dataavailable', { data: { size: -10 } as unknown as Blob });
    recorder.emit('dataavailable', { data: { size: Number.NaN } as unknown as Blob });

    // Bank 5 s on pause, resume with NaN clock, emit chunk-2 with Infinity clock (uses banked 5 s, never NaN).
    live.pause();
    clockMode = 'nan';
    live.resume();
    clockMode = 'inf';
    recorder.emit('dataavailable', { data: blob('chunk-2') });

    // Pause while clock throws: banked must stay finite (0), never NaN; resume and measure cleanly after recovery.
    clockMode = 'throw';
    live.pause();
    clockMode = 'finite';
    currentTime = 40_000;
    live.resume();
    currentTime = 52_000;
    recorder.emit('dataavailable', { data: blob('chunk-3') });

    await tick();
    expect(sent.map((p) => [p.seq, p.lengthSeconds])).toEqual([
      [0, 1],
      [1, 10],
      [2, 5],
      [3, 12],
    ]);
    live.abandon();
  });

  it('makes pause() and resume() no-op after abandon() or halt()', async () => {
    // After abandon(): even if recorder state remained recording/paused, pause() and resume() do not fire.
    const abandonedRecorder = makeFakeRecorder();
    abandonedRecorder.stop = () => {
      // Simulate a stubborn recorder whose state stays recording after stop() fails or lags.
    };
    const abandonedLive = startLiveCapture({
      enabled: true,
      makeRecorder: () => abandonedRecorder,
      send: () => Promise.resolve(),
      now: () => 1_000,
    })!;
    abandonedLive.abandon();
    abandonedLive.pause();
    abandonedRecorder.state = 'paused';
    abandonedLive.resume();
    expect(abandonedRecorder.pauseCalls).toBe(0);
    expect(abandonedRecorder.resumeCalls).toBe(0);

    // After halt() starts (even before the stop event resolves): pause() and resume() are no-ops.
    const haltingRecorder = makeFakeRecorder();
    haltingRecorder.stop = () => {
      // Stay in recording state until stop event arrives.
    };
    const haltingLive = startLiveCapture({
      enabled: true,
      makeRecorder: () => haltingRecorder,
      send: () => Promise.resolve(),
      now: () => 1_000,
      stopGraceMs: 5_000,
    })!;
    const haltPromise = haltingLive.halt();
    haltingLive.pause();
    haltingRecorder.state = 'paused';
    haltingLive.resume();
    expect(haltingRecorder.pauseCalls).toBe(0);
    expect(haltingRecorder.resumeCalls).toBe(0);

    haltingRecorder.emit('stop', {});
    await haltPromise;
  });
});

describe('createBrowserLiveRecorder resilience (#10897)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns null when MediaRecorder or MediaStream is unavailable', () => {
    vi.stubGlobal('MediaRecorder', undefined);
    const liveTrack = { readyState: 'live' } as unknown as MediaStreamTrack;
    expect(createBrowserLiveRecorder({ getAudioTracks: () => [liveTrack] })).toBeNull();

    class FakeMediaRecorder {
      state = 'inactive';
      static isTypeSupported = () => true;
      start() {}
      stop() {}
      pause() {}
      resume() {}
      addEventListener() {}
    }
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    vi.stubGlobal('MediaStream', undefined);
    expect(createBrowserLiveRecorder({ getAudioTracks: () => [liveTrack] })).toBeNull();
  });

  it('filters out ended audio tracks and returns null when none remain live', () => {
    const streamTrackInputs: MediaStreamTrack[][] = [];
    const recorderOptionsSeen: Array<{ mimeType?: string; audioBitsPerSecond?: number }> = [];

    class FakeMediaStream {
      tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[]) {
        this.tracks = tracks;
        streamTrackInputs.push(tracks);
      }
    }
    class FakeMediaRecorder {
      state = 'inactive';
      stream: FakeMediaStream;
      options: { mimeType?: string; audioBitsPerSecond?: number };
      static isTypeSupported = (type: string) => type === 'audio/webm;codecs=opus';
      constructor(stream: FakeMediaStream, options: { mimeType?: string; audioBitsPerSecond?: number }) {
        this.stream = stream;
        this.options = options;
        recorderOptionsSeen.push(options);
      }
      start() {}
      stop() {}
      pause() {}
      resume() {}
      addEventListener() {}
    }

    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);

    const endedTrack = { id: 'ended-1', readyState: 'ended' } as unknown as MediaStreamTrack;
    const liveTrack = { id: 'live-1', readyState: 'live' } as unknown as MediaStreamTrack;

    // Only ended tracks -> returns null without instantiating MediaStream or MediaRecorder.
    expect(createBrowserLiveRecorder({ getAudioTracks: () => [endedTrack] })).toBeNull();
    expect(streamTrackInputs).toHaveLength(0);
    expect(recorderOptionsSeen).toHaveLength(0);

    // Mixed ended + live tracks -> constructs MediaStream with only the live track.
    const recorder = createBrowserLiveRecorder({ getAudioTracks: () => [endedTrack, liveTrack] });
    expect(recorder).not.toBeNull();
    expect(streamTrackInputs).toEqual([[liveTrack]]);
    expect(recorderOptionsSeen).toEqual([{ mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 64_000 }]);
  });

  it('returns null safely when MediaRecorder constructor or getAudioTracks throws, and tolerates throwing isTypeSupported', () => {
    class FakeMediaStream {
      tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[]) {
        this.tracks = tracks;
      }
    }
    class ThrowingMediaRecorder {
      static isTypeSupported = () => true;
      constructor() {
        throw new Error('NotSupportedError');
      }
    }
    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('MediaRecorder', ThrowingMediaRecorder);

    const liveTrack = { id: 'live-1', readyState: 'live' } as unknown as MediaStreamTrack;
    expect(createBrowserLiveRecorder({ getAudioTracks: () => [liveTrack] })).toBeNull();

    // Throwing getAudioTracks returns null safely.
    expect(
      createBrowserLiveRecorder({
        getAudioTracks: () => {
          throw new Error('stream closed');
        },
      }),
    ).toBeNull();

    // Throwing isTypeSupported falls back cleanly to browser-default mimeType.
    const seenOptions: Array<{ mimeType?: string; audioBitsPerSecond?: number }> = [];
    class FallbackMediaRecorder {
      state = 'inactive';
      static isTypeSupported = () => {
        throw new Error('broken isTypeSupported');
      };
      constructor(_stream: FakeMediaStream, options: { mimeType?: string; audioBitsPerSecond?: number }) {
        seenOptions.push(options);
      }
      start() {}
      stop() {}
      pause() {}
      resume() {}
      addEventListener() {}
    }
    vi.stubGlobal('MediaRecorder', FallbackMediaRecorder);

    const fallbackRecorder = createBrowserLiveRecorder({ getAudioTracks: () => [liveTrack] });
    expect(fallbackRecorder).not.toBeNull();
    expect(seenOptions).toEqual([{ audioBitsPerSecond: 64_000 }]);
  });
});
