// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for desktop live-sender hardening (#10322): throwing isPermanent isolation,
// option/backoff/timeout bounds, push() validation & defensive byte snapshots, permanent 4xx stops, and drain/stop guards.
import { describe, expect, it, vi } from 'vitest';
import { createDesktopLiveSender, isPermanentLiveError, type LivePieceInput } from '../src/capture/live-sender.ts';

describe('isPermanentLiveError (#10322)', () => {
  it('treats all finite integer 4xx statuses except 408 and 429 as permanent', () => {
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

  it('stops permanently on 405/415 while retrying transient 408/429 responses', async () => {
    for (const status of [405, 410, 415, 451]) {
      let attempts = 0;
      const sender = createDesktopLiveSender({
        maxRetries: 3,
        sleep: async () => undefined,
        send: async () => {
          attempts += 1;
          throw Object.assign(new Error(`HTTP ${status}`), { status });
        },
      });
      sender.push(new Uint8Array([1, 2]), 'audio/webm', 15_000);
      sender.push(new Uint8Array([3, 4]), 'audio/webm', 15_000);
      await sender.finish({ timeoutMs: 2_000 });
      expect(attempts).toBe(1);
      expect(sender.status()).toEqual({ sent: 0, dropped: 2, stopped: true });
    }

    for (const status of [408, 429]) {
      let attempts = 0;
      const sender = createDesktopLiveSender({
        maxRetries: 2,
        sleep: async () => undefined,
        send: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error(`HTTP ${status}`), { status });
          }
        },
      });
      sender.push(new Uint8Array([5, 6]), 'audio/webm', 15_000);
      await sender.finish({ timeoutMs: 2_000 });
      expect(attempts).toBe(2);
      expect(sender.status()).toEqual({ sent: 1, dropped: 0, stopped: true });
    }
  });
});

describe('live-sender throwing isPermanent isolation (#10322)', () => {
  it('isolates a throwing isPermanent callback without stranding queued pieces or deadlocking finish()', async () => {
    const sentSeqs: number[] = [];
    let seq0Attempts = 0;
    const sender = createDesktopLiveSender({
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

    sender.push(new Uint8Array([1]), 'audio/webm', 15_000);
    sender.push(new Uint8Array([2]), 'audio/webm', 15_000);
    sender.push(new Uint8Array([3]), 'audio/webm', 15_000);

    await sender.finish({ timeoutMs: 5_000 });

    expect(seq0Attempts).toBe(2);
    expect(sentSeqs).toEqual([1, 2]);
    expect(sender.status()).toEqual({ sent: 2, dropped: 1, stopped: true });
  });
});

describe('live-sender option, backoff, and finish timeout bounds (#10322)', () => {
  it('normalizes non-finite and out-of-range maxQueue values safely', async () => {
    // NaN / Infinity fall back to default 8 (keeping seq 0 in-flight plus 8 newest queued pieces).
    for (const invalidQueue of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      let releaseFirst!: () => void;
      const sentSeqs: number[] = [];
      const sender = createDesktopLiveSender({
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
        sender.push(new Uint8Array([i + 1]), 'audio/webm', 15_000);
      }
      releaseFirst();
      await sender.finish({ timeoutMs: 2_000 });

      expect(sentSeqs).toEqual([0, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(sender.status()).toEqual({ sent: 9, dropped: 2, stopped: true });
    }

    // Negative / 0 maxQueue clamps to 1.
    for (const smallQueue of [-5, 0, 0.5]) {
      let releaseFirst!: () => void;
      const sentSeqs: number[] = [];
      const sender = createDesktopLiveSender({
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

      sender.push(new Uint8Array([1]), 'audio/webm', 15_000);
      sender.push(new Uint8Array([2]), 'audio/webm', 15_000);
      sender.push(new Uint8Array([3]), 'audio/webm', 15_000);
      sender.push(new Uint8Array([4]), 'audio/webm', 15_000);
      releaseFirst();
      await sender.finish({ timeoutMs: 2_000 });

      expect(sentSeqs).toEqual([0, 3]);
      expect(sender.status()).toEqual({ sent: 2, dropped: 2, stopped: true });
    }
  });

  it('normalizes maxRetries and baseDelayMs and caps exponential backoff at 300_000 ms', async () => {
    // Negative maxRetries clamps to 0 (single attempt, no retries).
    let negAttempts = 0;
    const negSender = createDesktopLiveSender({
      maxRetries: -3,
      sleep: async () => undefined,
      send: async () => {
        negAttempts += 1;
        throw new Error('offline');
      },
    });
    negSender.push(new Uint8Array([1]), 'audio/webm', 15_000);
    await negSender.finish({ timeoutMs: 2_000 });
    expect(negAttempts).toBe(1);
    expect(negSender.status()).toEqual({ sent: 0, dropped: 1, stopped: true });

    // NaN / Infinity maxRetries falls back to 3 (4 attempts total); NaN baseDelayMs falls back to 1000.
    const fallbackDelays: number[] = [];
    let fallbackAttempts = 0;
    const fallbackSender = createDesktopLiveSender({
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
    fallbackSender.push(new Uint8Array([1]), 'audio/webm', 15_000);
    await fallbackSender.finish({ timeoutMs: 2_000 });
    expect(fallbackAttempts).toBe(4);
    expect(fallbackDelays).toEqual([1000, 2000, 4000]);

    // Huge maxRetries clamps to 20 and exponential backoff caps at 300_000 ms (no 32-bit timer overflow).
    const cappedDelays: number[] = [];
    let cappedAttempts = 0;
    const cappedSender = createDesktopLiveSender({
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
    cappedSender.push(new Uint8Array([1]), 'audio/webm', 15_000);
    await cappedSender.finish({ timeoutMs: 2_000 });
    expect(cappedAttempts).toBe(21);
    expect(cappedDelays.slice(0, 5)).toEqual([60_000, 120_000, 240_000, 300_000, 300_000]);
    expect(cappedDelays.every((delay) => Number.isFinite(delay) && delay >= 0 && delay <= 300_000)).toBe(true);

    // Negative baseDelayMs clamps to 0.
    const zeroDelays: number[] = [];
    const zeroDelaySender = createDesktopLiveSender({
      maxRetries: 2,
      baseDelayMs: -100,
      sleep: async (ms) => {
        zeroDelays.push(ms);
      },
      send: async () => {
        throw new Error('offline');
      },
    });
    zeroDelaySender.push(new Uint8Array([1]), 'audio/webm', 15_000);
    await zeroDelaySender.finish({ timeoutMs: 2_000 });
    expect(zeroDelays).toEqual([0, 0]);
  });

  it('normalizes NaN, Infinity, negative, and oversized finish({ timeoutMs }) safely', async () => {
    vi.useFakeTimers();
    try {
      // NaN timeoutMs falls back to 10_000 ms instead of firing immediately at 0 ms.
      let releaseNan!: () => void;
      const nanSender = createDesktopLiveSender({
        send: async () => {
          await new Promise<void>((resolve) => {
            releaseNan = resolve;
          });
        },
      });
      nanSender.push(new Uint8Array([1, 2]), 'audio/webm', 5_000);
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

      // Infinity timeoutMs falls back to 10_000 ms and triggers timeout cleanly at 10_000 ms.
      const infSender = createDesktopLiveSender({
        send: () => new Promise<void>(() => undefined),
      });
      infSender.push(new Uint8Array([1]), 'audio/webm', 5_000);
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

      // Negative timeoutMs clamps to 0 ms.
      const negSender = createDesktopLiveSender({
        send: () => new Promise<void>(() => undefined),
      });
      negSender.push(new Uint8Array([1]), 'audio/webm', 5_000);
      await Promise.resolve();

      let negSettled = false;
      const negFinish = negSender.finish({ timeoutMs: -50 }).then(() => {
        negSettled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      await negFinish;
      expect(negSettled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Oversized timeoutMs clamps to 300_000 ms.
      const maxSender = createDesktopLiveSender({
        send: () => new Promise<void>(() => undefined),
      });
      maxSender.push(new Uint8Array([1]), 'audio/webm', 5_000);
      await Promise.resolve();

      let maxSettled = false;
      const maxFinish = maxSender.finish({ timeoutMs: 999_999 }).then(() => {
        maxSettled = true;
      });
      await vi.advanceTimersByTimeAsync(299_999);
      expect(maxSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await maxFinish;
      expect(maxSettled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('live-sender push() input validation and defensive byte snapshot (#10322)', () => {
  it('ignores non-Uint8Array, empty bytes, and blank/non-string mimeType without advancing nextSeq and trims mimeType', async () => {
    const received: LivePieceInput[] = [];
    const sender = createDesktopLiveSender({
      sleep: async () => undefined,
      send: async (piece) => {
        received.push(piece);
      },
    });

    sender.push(null as unknown as Uint8Array, 'audio/webm', 15_000);
    sender.push(undefined as unknown as Uint8Array, 'audio/webm', 15_000);
    sender.push(new ArrayBuffer(4) as unknown as Uint8Array, 'audio/webm', 15_000);
    sender.push([1, 2, 3] as unknown as Uint8Array, 'audio/webm', 15_000);
    sender.push(new Uint8Array(0), 'audio/webm', 15_000);
    sender.push(new Uint8Array([1, 2]), '', 15_000);
    sender.push(new Uint8Array([1, 2]), '   \t\n  ', 15_000);
    sender.push(new Uint8Array([1, 2]), null as unknown as string, 15_000);
    sender.push(new Uint8Array([1, 2]), 123 as unknown as string, 15_000);

    sender.push(new Uint8Array([10, 20, 30]), '  audio/webm;codecs=opus  ', 15_000);
    await sender.finish({ timeoutMs: 2_000 });

    expect(received).toHaveLength(1);
    expect(received[0]?.seq).toBe(0);
    expect(received[0]?.mimeType).toBe('audio/webm;codecs=opus');
    expect(Array.from(received[0]?.bytes ?? [])).toEqual([10, 20, 30]);
    expect(sender.status()).toEqual({ sent: 1, dropped: 0, stopped: true });
  });

  it('snapshots bytes defensively so caller buffer mutation after push() does not corrupt queued or retried pieces', async () => {
    let releaseFirst!: () => void;
    let seq1Attempts = 0;
    const snapshots: Array<{ seq: number; bytes: number[] }> = [];

    const sender = createDesktopLiveSender({
      maxRetries: 1,
      sleep: async () => undefined,
      send: async (piece) => {
        if (piece.seq === 0) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        if (piece.seq === 1) {
          seq1Attempts += 1;
          if (seq1Attempts === 1) {
            throw Object.assign(new Error('retry me'), { status: 503 });
          }
        }
        snapshots.push({ seq: piece.seq, bytes: Array.from(piece.bytes) });
      },
    });

    const firstBuf = new Uint8Array([1, 2, 3]);
    const backing = new Uint8Array([99, 4, 5, 6, 99]);
    const subView = backing.subarray(1, 4);
    const nodeBuf = Buffer.from([7, 8, 9]);

    sender.push(firstBuf, 'audio/webm', 5_000);
    sender.push(subView, 'audio/webm', 5_000);
    sender.push(nodeBuf, 'audio/webm', 5_000);

    // Mutate all caller buffers immediately after push() before delivery and retry complete.
    firstBuf.fill(0);
    backing.fill(255);
    nodeBuf.fill(0);

    releaseFirst();
    await sender.finish({ timeoutMs: 2_000 });

    expect(seq1Attempts).toBe(2);
    expect(snapshots).toEqual([
      { seq: 0, bytes: [1, 2, 3] },
      { seq: 1, bytes: [4, 5, 6] },
      { seq: 2, bytes: [7, 8, 9] },
    ]);
    expect(sender.status()).toEqual({ sent: 3, dropped: 0, stopped: true });
  });
});

describe('live-sender post-stop retry dispatch guard (#10322)', () => {
  it('never dispatches another send() attempt once stopped during retry backoff or in-flight failure', async () => {
    let attempts = 0;
    let sleepCalls = 0;
    let sender!: ReturnType<typeof createDesktopLiveSender>;

    sender = createDesktopLiveSender({
      maxRetries: 3,
      sleep: async () => {
        sleepCalls += 1;
        sender.abort();
      },
      send: async () => {
        attempts += 1;
        throw Object.assign(new Error('Service unavailable'), { status: 503 });
      },
    });

    sender.push(new Uint8Array([1, 2, 3]), 'audio/webm', 15_000);
    await sender.finish({ timeoutMs: 2_000 });

    expect(attempts).toBe(1);
    expect(sleepCalls).toBe(1);
    expect(sender.status()).toEqual({ sent: 0, dropped: 1, stopped: true });
  });

  it('never sleeps or retries when abort() is triggered during an in-flight failing send()', async () => {
    let attempts = 0;
    let sleepCalls = 0;
    let sender!: ReturnType<typeof createDesktopLiveSender>;

    sender = createDesktopLiveSender({
      maxRetries: 3,
      sleep: async () => {
        sleepCalls += 1;
      },
      send: async () => {
        attempts += 1;
        sender.abort();
        throw Object.assign(new Error('Service unavailable'), { status: 503 });
      },
    });

    sender.push(new Uint8Array([1, 2, 3]), 'audio/webm', 15_000);
    await sender.finish({ timeoutMs: 2_000 });

    expect(attempts).toBe(1);
    expect(sleepCalls).toBe(0);
    expect(sender.status()).toEqual({ sent: 0, dropped: 1, stopped: true });
  });
});
