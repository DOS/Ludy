// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for apps/desktop/src/capture/live-sender.ts (#11128):
// abort signal forwarding, post-stop rejection short-circuit before isPermanent,
// maxQueue upper cap, strict MIME hygiene, bounded per-piece copy cap, and upfront option validation.
import { describe, expect, it, vi } from 'vitest';
import {
  LIVE_MAX_SEQ,
  MAX_ALLOWED_QUEUE,
  MAX_LIVE_PIECE_BYTES,
  MAX_MIME_TYPE_LENGTH,
  createDesktopLiveSender,
  normalizeLiveMimeType,
  normalizeMaxQueue,
  type LivePieceInput,
  type LiveSenderOptions,
} from '../src/capture/live-sender.ts';

describe('live-sender abort signal propagation and post-stop accounting (#11128)', () => {
  it('forwards stopAbort.signal to options.send(piece, signal) and aborts in-flight uploads on abort()', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let isPermanentCalls = 0;
    let abortedPromise!: Promise<void>;

    const sender = createDesktopLiveSender({
      maxRetries: 3,
      sleep: async () => undefined,
      isPermanent: () => {
        isPermanentCalls += 1;
        return true;
      },
      send: (_piece, signal) => {
        signals.push(signal);
        abortedPromise = new Promise<void>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              // Even a permanent-looking status arriving after stop must short-circuit before isPermanent.
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError', status: 403 }));
            },
            { once: true },
          );
        });
        return abortedPromise;
      },
    });

    sender.push(new Uint8Array([1, 2, 3]), 'audio/webm', 15_000);
    sender.push(new Uint8Array([4, 5, 6]), 'audio/webm', 15_000);
    await Promise.resolve();

    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]?.aborted).toBe(false);

    sender.abort();
    expect(signals[0]?.aborted).toBe(true);

    await abortedPromise.catch(() => undefined);
    await sender.finish({ timeoutMs: 1_000 });

    expect(isPermanentCalls).toBe(0);
    expect(sender.status()).toEqual({ sent: 0, dropped: 2, stopped: true });
  });

  it('aborts in-flight send() on finish() timeout and skips isPermanent on post-timeout rejections', async () => {
    vi.useFakeTimers();
    try {
      let seenSignal: AbortSignal | undefined;
      let rejectInFlight!: (error: unknown) => void;
      let isPermanentCalls = 0;

      const sender = createDesktopLiveSender({
        maxRetries: 3,
        isPermanent: () => {
          isPermanentCalls += 1;
          throw new Error('isPermanent must not run after stop');
        },
        send: (_piece, signal) => {
          seenSignal = signal;
          return new Promise<void>((_resolve, reject) => {
            rejectInFlight = reject;
          });
        },
      });

      sender.push(new Uint8Array([1, 2]), 'audio/webm', 10_000);
      await Promise.resolve();
      expect(seenSignal?.aborted).toBe(false);

      const finishing = sender.finish({ timeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(50);
      await finishing;

      expect(seenSignal?.aborted).toBe(true);
      expect(sender.status().stopped).toBe(true);

      // Late rejection arriving after finish() timeout must not call isPermanent or retry.
      rejectInFlight(Object.assign(new Error('HTTP 403'), { status: 403 }));
      await Promise.resolve();
      await Promise.resolve();

      expect(isPermanentCalls).toBe(0);
      expect(sender.status()).toEqual({ sent: 0, dropped: 1, stopped: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts immediately on finish({ timeoutMs: 0 }) without scheduling a timeout timer', async () => {
    vi.useFakeTimers();
    try {
      let seenSignal: AbortSignal | undefined;
      let isPermanentCalls = 0;

      const sender = createDesktopLiveSender({
        isPermanent: () => {
          isPermanentCalls += 1;
          return true;
        },
        send: (_piece, signal) => {
          seenSignal = signal;
          return new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
          });
        },
      });

      sender.push(new Uint8Array([7, 8]), 'audio/webm', 5_000);
      await Promise.resolve();

      const done = sender.finish({ timeoutMs: 0 });
      expect(seenSignal?.aborted).toBe(true);
      expect(sender.status().stopped).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await done;
      await Promise.resolve();

      expect(isPermanentCalls).toBe(0);
      expect(sender.status()).toEqual({ sent: 0, dropped: 1, stopped: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops without retrying when isPermanent triggers abort() re-entrantly and remains compatible with 1-arg send callers', async () => {
    let attempts = 0;
    let sleepCalls = 0;
    let sender!: ReturnType<typeof createDesktopLiveSender>;

    sender = createDesktopLiveSender({
      maxRetries: 3,
      sleep: async () => {
        sleepCalls += 1;
      },
      isPermanent: () => {
        sender.abort();
        return false;
      },
      send: async (piece: LivePieceInput) => {
        attempts += 1;
        expect(piece.seq).toBe(0);
        throw new Error('transient');
      },
    });

    sender.push(new Uint8Array([9]), 'audio/webm', 5_000);
    await sender.finish({ timeoutMs: 2_000 });

    expect(attempts).toBe(1);
    expect(sleepCalls).toBe(0);
    expect(sender.status()).toEqual({ sent: 0, dropped: 1, stopped: true });
  });
});

describe('live-sender maxQueue upper bound (#11128)', () => {
  it('clamps normalizeMaxQueue to MAX_ALLOWED_QUEUE (LIVE_MAX_SEQ + 1 = 1000)', () => {
    expect(MAX_ALLOWED_QUEUE).toBe(LIVE_MAX_SEQ + 1);
    expect(MAX_ALLOWED_QUEUE).toBe(1000);

    expect(normalizeMaxQueue(undefined)).toBe(8);
    expect(normalizeMaxQueue(Number.NaN)).toBe(8);
    expect(normalizeMaxQueue(Number.POSITIVE_INFINITY)).toBe(8);
    expect(normalizeMaxQueue(Number.NEGATIVE_INFINITY)).toBe(8);
    expect(normalizeMaxQueue(-100)).toBe(1);
    expect(normalizeMaxQueue(0)).toBe(1);
    expect(normalizeMaxQueue(0.9)).toBe(1);
    expect(normalizeMaxQueue(5.9)).toBe(5);
    expect(normalizeMaxQueue(1000)).toBe(1000);
    expect(normalizeMaxQueue(1000.9)).toBe(1000);
    expect(normalizeMaxQueue(1001)).toBe(1000);
    expect(normalizeMaxQueue(10_000_000)).toBe(1000);
    expect(normalizeMaxQueue(Number.MAX_SAFE_INTEGER)).toBe(1000);
  });

  it('bounds queued pieces under huge finite maxQueue and drops pushes past LIVE_MAX_SEQ', async () => {
    let releaseFirst!: () => void;
    const sentSeqs: number[] = [];

    const sender = createDesktopLiveSender({
      maxQueue: Number.MAX_SAFE_INTEGER,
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

    for (let i = 0; i < MAX_ALLOWED_QUEUE + 5; i += 1) {
      sender.push(new Uint8Array([1]), 'audio/webm', 15_000);
    }

    releaseFirst();
    await sender.finish({ timeoutMs: 5_000 });

    expect(sentSeqs).toHaveLength(MAX_ALLOWED_QUEUE);
    expect(sentSeqs[0]).toBe(0);
    expect(sentSeqs[sentSeqs.length - 1]).toBe(LIVE_MAX_SEQ);
    expect(sender.status()).toEqual({ sent: MAX_ALLOWED_QUEUE, dropped: 5, stopped: true });
  });
});

describe('live-sender MIME hygiene and per-piece byte cap (#11128)', () => {
  it('accepts valid audio/ and video/ MIME types with optional safe parameters and trims ASCII spaces', () => {
    expect(normalizeLiveMimeType('audio/webm')).toBe('audio/webm');
    expect(normalizeLiveMimeType('  audio/webm;codecs=opus  ')).toBe('audio/webm;codecs=opus');
    expect(normalizeLiveMimeType('audio/webm; codecs=opus')).toBe('audio/webm;codecs=opus');
    expect(normalizeLiveMimeType('audio/ogg;codecs=opus')).toBe('audio/ogg;codecs=opus');
    expect(normalizeLiveMimeType('audio/mp4;codecs=mp4a.40.2')).toBe('audio/mp4;codecs=mp4a.40.2');
    expect(normalizeLiveMimeType('audio/x-wav')).toBe('audio/x-wav');
    expect(normalizeLiveMimeType('audio/L16; rate=16000; channels=1')).toBe('audio/L16;rate=16000;channels=1');
    expect(normalizeLiveMimeType('video/webm;codecs=vp9,opus')).toBe('video/webm;codecs=vp9,opus');
    expect(normalizeLiveMimeType('video/mp4;codecs="avc1.42E01E,mp4a.40.2"')).toBe(
      'video/mp4;codecs="avc1.42E01E,mp4a.40.2"',
    );
    expect(normalizeLiveMimeType('AUDIO/WEBM')).toBe('AUDIO/WEBM');
  });

  it('rejects control chars, CRLF, whitespace, header-poisoning, non-audio/video, and oversized MIME strings', async () => {
    const invalidMimes: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      42,
      {},
      'text/plain',
      'application/octet-stream',
      'image/png',
      'audio',
      'audio/',
      'video/',
      'audio/-bad',
      'audio/.bad',
      'audio/webm/extra',
      'audio/webm\r\nX-Injected: 1',
      'audio/webm\nX-Injected: 1',
      'audio/webm\r',
      '\raudio/webm',
      '\naudio/webm',
      'audio/webm\t',
      '\taudio/webm',
      'audio/webm\u0000',
      'audio/webm\u007f',
      'audio/webm\u0085',
      'audio/webm\u00a0',
      '\u00a0audio/webm',
      'audio/webm\u200b',
      'audio/webm\u2028',
      'audio/webm\u2029',
      'audio/webm\ufeff',
      'audio/webm\u3000',
      'audio/webm\ud800',
      'audio/ webm',
      'audio /webm',
      'audio/webm extra',
      'audio/webm; codecs=opus extra',
      'audio/webm; codecs = opus',
      'audio/webm;\tcodecs=opus',
      'audio/webm;',
      'audio/webm;codecs=',
      'audio/webm;=opus',
      'audio/webm;codecs=opus;',
      'audio/webm;codecs=opus,',
      'audio/webm;codecs="unclosed',
      'audio/webm;badparam',
      'audio/webm;codecs=opus:evil',
      `audio/${'a'.repeat(MAX_MIME_TYPE_LENGTH)}`,
      `${' '.repeat(MAX_MIME_TYPE_LENGTH * 2)}audio/webm`,
    ];

    for (const mime of invalidMimes) {
      expect(normalizeLiveMimeType(mime)).toBeNull();
    }

    const received: LivePieceInput[] = [];
    const sender = createDesktopLiveSender({
      sleep: async () => undefined,
      send: async (piece) => {
        received.push(piece);
      },
    });

    let copyTriggeredOnInvalidMime = false;
    const guardedBytes = new Proxy(new Uint8Array([1, 2, 3]), {
      get(target, prop) {
        if (prop === Symbol.iterator) {
          copyTriggeredOnInvalidMime = true;
          throw new Error('must not copy bytes for invalid mimeType');
        }
        return Reflect.get(target, prop, target);
      },
    });

    for (const mime of invalidMimes) {
      sender.push(guardedBytes, mime as string, 15_000);
    }

    sender.push(new Uint8Array([11, 22]), 'audio/webm;codecs=opus', 15_000);
    await sender.finish({ timeoutMs: 2_000 });

    expect(copyTriggeredOnInvalidMime).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]?.seq).toBe(0);
    expect(received[0]?.mimeType).toBe('audio/webm;codecs=opus');
    expect(sender.status()).toEqual({ sent: 1, dropped: 0, stopped: true });
  });

  it('rejects oversized pieces before copying buffers while accepting pieces up to MAX_LIVE_PIECE_BYTES', async () => {
    const receivedSizes: number[] = [];
    const receivedSeqs: number[] = [];
    const sender = createDesktopLiveSender({
      sleep: async () => undefined,
      send: async (piece) => {
        receivedSizes.push(piece.bytes.byteLength);
        receivedSeqs.push(piece.seq);
      },
    });

    // Guarded oversized Proxy proves new Uint8Array(bytes) is never called before the byte-cap check.
    let copyAttempted = false;
    const oversizedProxy = new Proxy(new Uint8Array(4), {
      get(target, prop) {
        if (prop === 'byteLength') return MAX_LIVE_PIECE_BYTES + 1;
        if (prop === Symbol.iterator || prop === 'length' || prop === 'buffer') {
          copyAttempted = true;
          throw new Error('must not copy oversized buffer');
        }
        return Reflect.get(target, prop, target);
      },
    });

    sender.push(oversizedProxy, 'audio/webm', 15_000);
    expect(copyAttempted).toBe(false);

    // Real oversized Uint8Array is also dropped without advancing nextSeq.
    sender.push(new Uint8Array(MAX_LIVE_PIECE_BYTES + 1), 'audio/webm', 15_000);

    // Exact MAX_LIVE_PIECE_BYTES boundary succeeds and receives seq 0.
    sender.push(new Uint8Array(MAX_LIVE_PIECE_BYTES), 'audio/webm', 15_000);

    await sender.finish({ timeoutMs: 2_000 });

    expect(receivedSizes).toEqual([MAX_LIVE_PIECE_BYTES]);
    expect(receivedSeqs).toEqual([0]);
    expect(sender.status()).toEqual({ sent: 1, dropped: 2, stopped: true });
  });
});

describe('live-sender upfront option validation (#11128)', () => {
  it('throws TypeError synchronously when options or options.send is invalid', () => {
    const invalidOptions: unknown[] = [
      undefined,
      null,
      'send',
      123,
      true,
      [],
      {},
      { send: undefined },
      { send: null },
      { send: 'not-a-function' },
      { send: 42 },
      { send: {} },
    ];

    for (const opts of invalidOptions) {
      expect(() => createDesktopLiveSender(opts as LiveSenderOptions)).toThrow(TypeError);
    }
  });

  it('coerces non-function sleep and isPermanent options back to safe defaults', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const sender = createDesktopLiveSender({
        maxRetries: 1,
        baseDelayMs: 50,
        sleep: 'not-a-function' as unknown as NonNullable<LiveSenderOptions['sleep']>,
        isPermanent: 123 as unknown as NonNullable<LiveSenderOptions['isPermanent']>,
        send: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error('Service unavailable'), { status: 503 });
          }
        },
      });

      sender.push(new Uint8Array([1, 2, 3]), 'audio/webm', 5_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(attempts).toBe(1);

      await vi.advanceTimersByTimeAsync(50);
      await sender.finish({ timeoutMs: 1_000 });

      expect(attempts).toBe(2);
      expect(sender.status()).toEqual({ sent: 1, dropped: 0, stopped: true });

      // Default isPermanentLiveError also stops permanently on 404 when options.isPermanent is invalid.
      let permAttempts = 0;
      const permSender = createDesktopLiveSender({
        maxRetries: 3,
        sleep: null as unknown as NonNullable<LiveSenderOptions['sleep']>,
        isPermanent: {} as unknown as NonNullable<LiveSenderOptions['isPermanent']>,
        send: async () => {
          permAttempts += 1;
          throw Object.assign(new Error('Not found'), { status: 404 });
        },
      });

      permSender.push(new Uint8Array([4, 5]), 'audio/webm', 5_000);
      await permSender.finish({ timeoutMs: 1_000 });

      expect(permAttempts).toBe(1);
      expect(permSender.status()).toEqual({ sent: 0, dropped: 1, stopped: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('captures validated send callback upfront so later mutation of options.send does not break delivery', async () => {
    const sentSeqs: number[] = [];
    const options: LiveSenderOptions = {
      sleep: async () => undefined,
      send: async (piece) => {
        sentSeqs.push(piece.seq);
      },
    };

    const sender = createDesktopLiveSender(options);
    (options as { send: unknown }).send = null;

    sender.push(new Uint8Array([1, 2]), 'audio/webm', 5_000);
    await sender.finish({ timeoutMs: 2_000 });

    expect(sentSeqs).toEqual([0]);
    expect(sender.status()).toEqual({ sent: 1, dropped: 0, stopped: true });
  });
});
