// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #10882: offscreen start/stop and synchronous onLost invariants
// (preserving #9996/#10053 reply contracts), sanitizeLostTitle Unicode/NFC/surrogate/cap hygiene,
// enqueuePauseOperation numeric sanitization, and plain-object/own-property IPC dispatch hardening.
import { afterEach, describe, expect, it, vi } from 'vitest';

type RuntimeListener = (raw: unknown, sender: unknown, respond: (res?: unknown) => void) => boolean | undefined;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 24): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await flushMicrotasks(24);
}

const MEETING_ID_1 = '10882000-0000-4000-8000-000000000001';
const MEETING_ID_2 = '10882000-0000-4000-8000-000000000002';

const baseCaptureStart = (overrides: Record<string, unknown> = {}) => ({
  target: 'offscreen' as const,
  type: 'capture-start' as const,
  address: 'https://api.ludy.vn',
  token: 'crx_test',
  orgId: 'org-1',
  uploads: 'direct' as const,
  title: 'Weekly Sync',
  consentMethod: 'told_at_start' as const,
  consentAgreed: true,
  keepVideo: false,
  liveNotes: false,
  streamId: 'stream-1',
  ...overrides,
});

function createSendOffscreen(listener: RuntimeListener, senderId = 'ext-offscreen') {
  return (msg: unknown) =>
    new Promise<unknown>((resolve) => {
      let resolved = false;
      const respond = (reply?: unknown) => {
        resolved = true;
        resolve(reply);
      };
      const handled = listener(msg, { id: senderId }, respond);
      if (!handled && !resolved) resolve(undefined);
    });
}

function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) {
    count += 1;
  }
  return count;
}

describe('offscreen lifecycle and IPC hardening (#10882)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../src/capture-run.ts');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('aborts capture-start before startCapture when capture-stop arrives during stale failedStop cleanup, and tears down cleanly if onLost throws during mid-start stop', async () => {
    vi.resetModules();
    vi.useFakeTimers();

    const listeners: RuntimeListener[] = [];
    const sentMessages: unknown[] = [];
    const staleStopDeferred = createDeferred<{ uploaded: boolean; meetingId: string }>();
    const midStartDeferred = createDeferred<{
      ok: true;
      running: {
        meetingId: string;
        startedAt: number;
        micMissing: boolean;
        elapsedMs: () => number;
        onLost: (cb: (reason: 'tab_closed' | 'unknown' | 'storage_full') => void) => void;
        stop: () => Promise<{ uploaded: boolean; meetingId: string }>;
      };
    }>();

    let startCaptureCalls = 0;
    let firstStopCalls = 0;
    let secondStopCalls = 0;

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => {
        startCaptureCalls += 1;
        if (startCaptureCalls === 1) {
          return {
            ok: true,
            running: {
              meetingId: MEETING_ID_1,
              startedAt: 1_700_000_000_000,
              micMissing: false,
              elapsedMs: () => 2_000,
              onLost: () => undefined,
              stop: async () => {
                firstStopCalls += 1;
                if (firstStopCalls === 1) throw new Error('first stop failed');
                return staleStopDeferred.promise;
              },
            },
          };
        }
        return midStartDeferred.promise;
      },
    }));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: async (msg: unknown) => {
          sentMessages.push(msg);
          return undefined;
        },
        onMessage: {
          addListener: (fn: RuntimeListener) => listeners.push(fn),
        },
      },
    });

    await import('../src/offscreen.ts');
    const sendOffscreen = createSendOffscreen(listeners[0]!);

    // Put capture #1 into failedStop state.
    expect(await sendOffscreen(baseCaptureStart({ streamId: 'stream-1' }))).toMatchObject({ ok: true, meetingId: MEETING_ID_1 });
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-stop' })).toEqual({ ok: false, reason: 'error' });

    // Start capture #2: begins awaiting staleFailed.stop() before calling startCapture().
    const startDuringCleanup = sendOffscreen(baseCaptureStart({ streamId: 'stream-2' }));
    await flushMicrotasks();
    expect(firstStopCalls).toBe(2);
    expect(startCaptureCalls).toBe(1);

    // capture-stop arrives while staleFailed.stop() is still pending.
    const stopDuringCleanup = sendOffscreen({ target: 'offscreen', type: 'capture-stop' });
    await flushMicrotasks();

    staleStopDeferred.resolve({ uploaded: true, meetingId: MEETING_ID_1 });
    expect(await startDuringCleanup).toEqual({ ok: false, reason: 'setup' });
    expect(await stopDuringCleanup).toEqual({ ok: false, reason: 'idle' });
    expect(startCaptureCalls).toBe(1);

    // Next start enters startCapture() while capture-stop arrives mid-flight, and onLost registration throws.
    const startThrowingOnLost = sendOffscreen(baseCaptureStart({ streamId: 'stream-3' }));
    await flushMicrotasks();
    expect(startCaptureCalls).toBe(2);

    const stopMidStart = sendOffscreen({ target: 'offscreen', type: 'capture-stop' });
    await flushMicrotasks();

    midStartDeferred.resolve({
      ok: true,
      running: {
        meetingId: MEETING_ID_2,
        startedAt: 1_700_000_010_000,
        micMissing: false,
        elapsedMs: () => 500,
        onLost: () => {
          throw new Error('onLost attach failed');
        },
        stop: async () => {
          secondStopCalls += 1;
          return { uploaded: false, meetingId: MEETING_ID_2 };
        },
      },
    });

    expect(await startThrowingOnLost).toEqual({ ok: false, reason: 'setup' });
    expect(await stopMidStart).toEqual({ ok: false, reason: 'idle' });
    expect(secondStopCalls).toBe(1);
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-status' })).toEqual({ active: false });

    await vi.advanceTimersByTimeAsync(2_500);
    expect(sentMessages).toEqual([]);
  });

  it('prevents orphaned tickers and duplicate stops on synchronous onLost, including when onLost throws after firing', async () => {
    vi.resetModules();
    vi.useFakeTimers();

    const listeners: RuntimeListener[] = [];
    const sentMessages: unknown[] = [];
    const events: string[] = [];
    let attempt = 0;
    let stop1Calls = 0;
    let stop2Calls = 0;

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: true,
            running: {
              meetingId: MEETING_ID_1,
              startedAt: 1_700_000_000_000,
              micMissing: false,
              elapsedMs: () => 1_000,
              onLost: (cb: (reason: 'tab_closed' | 'unknown' | 'storage_full') => void) => {
                // Firing twice synchronously must be idempotent and never start a ticker.
                cb('tab_closed');
                cb('unknown');
              },
              stop: async () => {
                stop1Calls += 1;
                return { uploaded: true, meetingId: MEETING_ID_1 };
              },
            },
          };
        }
        if (attempt === 2) {
          return {
            ok: true,
            running: {
              meetingId: MEETING_ID_2,
              startedAt: 1_700_000_005_000,
              micMissing: false,
              elapsedMs: () => 2_000,
              onLost: (cb: (reason: 'tab_closed' | 'unknown' | 'storage_full') => void) => {
                cb('storage_full');
                throw new Error('post-cb onLost error');
              },
              stop: async () => {
                stop2Calls += 1;
                return { uploaded: false, meetingId: MEETING_ID_2 };
              },
            },
          };
        }
        return {
          ok: true,
          running: {
            meetingId: MEETING_ID_2,
            startedAt: 1_700_000_010_000,
            micMissing: false,
            elapsedMs: () => 3_000,
            onLost: () => undefined,
            stop: async () => ({ uploaded: true, meetingId: MEETING_ID_2 }),
          },
        };
      },
    }));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: async (msg: { type?: string }) => {
          sentMessages.push(msg);
          if (msg.type === 'lost') events.push('lost-sent');
          return undefined;
        },
        onMessage: {
          addListener: (fn: RuntimeListener) => listeners.push(fn),
        },
      },
    });

    await import('../src/offscreen.ts');
    const listener = listeners[0]!;
    const sendOffscreen = createSendOffscreen(listener);

    // Case 1: synchronous double onLost preserves #9996 ordering (start reply before lost), stops once, and starts zero tickers.
    const reply1 = await new Promise<unknown>((resolve) => {
      const handled = listener(
        baseCaptureStart({
          streamId: 'stream-sync-1',
          title: 'Ho\u0323p\u034F tua\u0302\u0300n\u{E0001}\u200B',
        }),
        { id: 'ext-offscreen' },
        (res) => {
          events.push('start-replied');
          resolve(res);
        },
      );
      expect(handled).toBe(true);
    });
    expect(reply1).toMatchObject({ ok: true, meetingId: MEETING_ID_1 });

    await flushMicrotasks(40);
    expect(events).toEqual(['start-replied', 'lost-sent']);
    expect(stop1Calls).toBe(1);
    expect(sentMessages).toEqual([
      {
        type: 'lost',
        reason: 'tab_closed',
        meetingId: MEETING_ID_1,
        title: 'Họp tuần',
        uploaded: true,
      },
    ]);

    // Advance timers: no orphaned 1s ticker may fire.
    await vi.advanceTimersByTimeAsync(3_500);
    expect(sentMessages).toHaveLength(1);
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-status' })).toEqual({ active: false });

    // Case 2: synchronous onLost followed by synchronous throw must not double-stop, deadlock stopping, or leak tickers.
    const reply2 = await sendOffscreen(baseCaptureStart({ streamId: 'stream-sync-throw' }));
    expect(reply2).toEqual({ ok: false, reason: 'setup' });
    await flushMicrotasks(40);
    expect(stop2Calls).toBe(1);
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-status' })).toEqual({ active: false });

    const countBeforeTimers = sentMessages.length;
    await vi.advanceTimersByTimeAsync(2_500);
    expect(sentMessages).toHaveLength(countBeforeTimers);

    // Subsequent capture starts cleanly.
    expect(await sendOffscreen(baseCaptureStart({ streamId: 'stream-recover' }))).toMatchObject({
      ok: true,
      meetingId: MEETING_ID_2,
    });
  });

  it('hardens sanitizeLostTitle against non-strings, lone surrogates, format/tag/CGJ/separator chars, NFD Vietnamese, and length ceiling', async () => {
    vi.resetModules();
    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => ({ ok: false, reason: 'setup' }),
    }));
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: async () => undefined,
        onMessage: { addListener: () => undefined },
      },
    });

    const { sanitizeLostTitle } = await import('../src/offscreen.ts');

    // Non-string inputs return empty string without throwing.
    for (const invalid of [null, undefined, 0, 42, true, {}, [], Symbol('title')]) {
      expect(sanitizeLostTitle(invalid)).toBe('');
    }

    // Lone surrogates are stripped cleanly without U+FFFD, while valid astral pairs stay intact.
    expect(sanitizeLostTitle('Họp \uD800Q4 \uDC00\uD800 \uD800\uD83D\uDE80')).toBe('Họp Q4 🚀');
    expect(sanitizeLostTitle('A\uD800B\uDC00C')).toBe('ABC');
    expect(sanitizeLostTitle('A\uD800B\uDC00C').includes('\uFFFD')).toBe(false);

    // Invisible/format/bidi/CGJ/tag/line-separator chars are all stripped.
    const noisy =
      '  Họp\u0000\u001F\u007F\u009F\u200B\u200C\u200D\uFEFF\u2060\u00AD\u034F\u061C\u200E\u200F\u202A\u202E\u2066\u2069\u180E\uFFF9\uFFFA\uFFFB\u{E0000}\u{E0001}\u{E007F}\u2028\u2029\r\n\tQ4  ';
    expect(sanitizeLostTitle(noisy)).toBe('Họp Q4');

    // Decomposed Vietnamese (NFD) and CGJ-interrupted combining sequences normalize to NFC.
    expect(sanitizeLostTitle('Ho\u0323p tua\u0302\u0300n')).toBe('Họp tuần');
    expect(sanitizeLostTitle('e\u034F\u0302')).toBe('ê');

    // Bounded to 200 code points without splitting surrogate pairs or trailing spaces.
    const emojiBoundary = `${'A'.repeat(199)}\uD83D\uDE80extra`;
    const cappedEmoji = sanitizeLostTitle(emojiBoundary);
    expect(cappedEmoji).toBe(`${'A'.repeat(199)}\uD83D\uDE80`);
    expect(countCodePoints(cappedEmoji)).toBe(200);
    expect(cappedEmoji.isWellFormed()).toBe(true);

    const spaceBoundary = `${'B'.repeat(199)} trailing`;
    const cappedSpace = sanitizeLostTitle(spaceBoundary);
    expect(cappedSpace).toBe('B'.repeat(199));
    expect(countCodePoints(cappedSpace)).toBe(199);

    const overlong = 'C'.repeat(450);
    const cappedOverlong = sanitizeLostTitle(overlong);
    expect(countCodePoints(cappedOverlong)).toBe(200);
  });

  it('sanitizes non-finite, negative, and -0 elapsedMs and resumedAt values in enqueuePauseOperation', async () => {
    vi.resetModules();
    const listeners: RuntimeListener[] = [];
    const fixedNow = 1_700_000_555_000;
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    let pauseResult: { paused: boolean; elapsedMs: number } = { paused: true, elapsedMs: Number.NaN };
    let resumeResult: { paused: boolean; elapsedMs: number; resumedAt: number } = {
      paused: false,
      elapsedMs: Number.POSITIVE_INFINITY,
      resumedAt: Number.NaN,
    };
    let fallbackElapsed = -500;
    let startCount = 0;

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => {
        startCount += 1;
        if (startCount === 1) {
          return {
            ok: true,
            running: {
              meetingId: MEETING_ID_1,
              startedAt: 1_700_000_000_000,
              micMissing: false,
              elapsedMs: () => 1_000,
              pause: async () => pauseResult,
              resume: async () => resumeResult,
              onLost: () => undefined,
              stop: async () => ({ uploaded: true, meetingId: MEETING_ID_1 }),
            },
          };
        }
        // Second capture omits optional pause/resume methods so offscreen falls back to target.elapsedMs() and Date.now().
        return {
          ok: true,
          running: {
            meetingId: MEETING_ID_2,
            startedAt: 1_700_000_000_000,
            micMissing: false,
            elapsedMs: () => fallbackElapsed,
            onLost: () => undefined,
            stop: async () => ({ uploaded: true, meetingId: MEETING_ID_2 }),
          },
        };
      },
    }));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: async () => undefined,
        onMessage: { addListener: (fn: RuntimeListener) => listeners.push(fn) },
      },
    });

    await import('../src/offscreen.ts');
    const sendOffscreen = createSendOffscreen(listeners[0]!);
    expect(await sendOffscreen(baseCaptureStart())).toMatchObject({ ok: true, meetingId: MEETING_ID_1 });

    // Pause: NaN, Infinity, -Infinity, negative, and -0 all clamp to +0.
    for (const badElapsed of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -250, -0]) {
      pauseResult = { paused: true, elapsedMs: badElapsed };
      const reply = (await sendOffscreen({ target: 'offscreen', type: 'capture-pause' })) as {
        ok: true;
        paused: boolean;
        elapsedMs: number;
      };
      expect(reply).toEqual({ ok: true, paused: true, elapsedMs: 0 });
      expect(Object.is(reply.elapsedMs, 0)).toBe(true);
    }

    // Resume: bad elapsedMs clamps to +0; bad resumedAt falls back to finite non-negative Date.now(); -0 normalizes to +0.
    for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100]) {
      resumeResult = { paused: false, elapsedMs: badVal, resumedAt: badVal };
      const reply = (await sendOffscreen({ target: 'offscreen', type: 'capture-resume' })) as {
        ok: true;
        paused: boolean;
        elapsedMs: number;
        resumedAt: number;
      };
      expect(reply).toEqual({ ok: true, paused: false, elapsedMs: 0, resumedAt: fixedNow });
      expect(Object.is(reply.elapsedMs, 0)).toBe(true);
    }

    resumeResult = { paused: false, elapsedMs: -0, resumedAt: -0 };
    const negZeroResume = (await sendOffscreen({ target: 'offscreen', type: 'capture-resume' })) as {
      ok: true;
      paused: boolean;
      elapsedMs: number;
      resumedAt: number;
    };
    expect(negZeroResume).toEqual({ ok: true, paused: false, elapsedMs: 0, resumedAt: 0 });
    expect(Object.is(negZeroResume.elapsedMs, 0)).toBe(true);
    expect(Object.is(negZeroResume.resumedAt, 0)).toBe(true);

    // Stop first capture, start second without pause/resume methods to verify target.elapsedMs() fallback clamping.
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-stop' })).toEqual({
      ok: true,
      uploaded: true,
      meetingId: MEETING_ID_1,
    });
    expect(await sendOffscreen(baseCaptureStart({ streamId: 'stream-fallback' }))).toMatchObject({
      ok: true,
      meetingId: MEETING_ID_2,
    });

    fallbackElapsed = -0;
    const fallbackPause = (await sendOffscreen({ target: 'offscreen', type: 'capture-pause' })) as {
      ok: true;
      paused: boolean;
      elapsedMs: number;
    };
    expect(fallbackPause).toEqual({ ok: true, paused: true, elapsedMs: 0 });
    expect(Object.is(fallbackPause.elapsedMs, 0)).toBe(true);

    fallbackElapsed = Number.NaN;
    const fallbackResume = (await sendOffscreen({ target: 'offscreen', type: 'capture-resume' })) as {
      ok: true;
      paused: boolean;
      elapsedMs: number;
      resumedAt: number;
    };
    expect(fallbackResume).toEqual({ ok: true, paused: false, elapsedMs: 0, resumedAt: fixedNow });

    // Cleanly stop capture #2 so the real 1s ticker interval never leaks into subsequent tests.
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-stop' })).toEqual({
      ok: true,
      uploaded: true,
      meetingId: MEETING_ID_2,
    });
  });

  it('rejects inherited prototype properties, non-plain objects, hostile getters, and TOCTOU type getters in handleMessage', async () => {
    vi.resetModules();
    const listeners: RuntimeListener[] = [];

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => ({ ok: false, reason: 'setup' }),
    }));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: async () => undefined,
        onMessage: { addListener: (fn: RuntimeListener) => listeners.push(fn) },
      },
    });

    await import('../src/offscreen.ts');
    const listener = listeners[0]!;
    const respond = vi.fn();

    // Non-plain objects and prototype-inherited messages must be ignored.
    const inheritedProto = Object.create({ target: 'offscreen', type: 'capture-status' }) as Record<string, unknown>;
    class CustomCommand {
      target = 'offscreen';
      type = 'capture-status';
    }
    for (const payload of [inheritedProto, new CustomCommand(), new Date(), new Map()]) {
      expect(() => listener(payload, { id: 'ext-offscreen' }, respond)).not.toThrow();
      expect(listener(payload, { id: 'ext-offscreen' }, respond)).toBeUndefined();
    }
    expect(respond).not.toHaveBeenCalled();

    // Inherited properties on Object.prototype must not hijack dispatch.
    const objectProto = Object.prototype as Record<string, unknown>;
    Object.defineProperty(objectProto, 'target', { value: 'offscreen', configurable: true, writable: true });
    Object.defineProperty(objectProto, 'type', { value: 'capture-status', configurable: true, writable: true });
    try {
      expect(listener({}, { id: 'ext-offscreen' }, respond)).toBeUndefined();
      expect(listener({ target: 'offscreen' }, { id: 'ext-offscreen' }, respond)).toBeUndefined();
      expect(listener({ type: 'capture-status' }, { id: 'ext-offscreen' }, respond)).toBeUndefined();
      expect(respond).not.toHaveBeenCalled();
    } finally {
      delete objectProto.target;
      delete objectProto.type;
    }

    // Null-prototype plain objects with own properties remain valid.
    const nullProtoStatus = Object.assign(Object.create(null) as Record<string, unknown>, {
      target: 'offscreen',
      type: 'capture-status',
    });
    let statusReply: unknown;
    expect(
      listener(nullProtoStatus, { id: 'ext-offscreen' }, (res) => {
        statusReply = res;
      }),
    ).toBeUndefined();
    expect(statusReply).toEqual({ active: false });

    // Hostile getters on raw.target, raw.type, sender.id, and Proxy.getPrototypeOf never throw uncaught errors.
    const hostileTarget = {};
    Object.defineProperty(hostileTarget, 'target', {
      enumerable: true,
      get() {
        throw new Error('hostile target getter');
      },
    });
    const hostileType = { target: 'offscreen' };
    Object.defineProperty(hostileType, 'type', {
      enumerable: true,
      get() {
        throw new Error('hostile type getter');
      },
    });
    const hostileSender = {};
    Object.defineProperty(hostileSender, 'id', {
      enumerable: true,
      get() {
        throw new Error('hostile sender getter');
      },
    });
    const hostileProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('hostile proxy proto');
        },
      },
    );

    for (const [payload, sender] of [
      [hostileTarget, { id: 'ext-offscreen' }],
      [hostileType, { id: 'ext-offscreen' }],
      [{ target: 'offscreen', type: 'capture-status' }, hostileSender],
      [hostileProxy, { id: 'ext-offscreen' }],
    ] as const) {
      expect(() => listener(payload, sender, respond)).not.toThrow();
      expect(listener(payload, sender, respond)).toBeUndefined();
    }
    expect(respond).not.toHaveBeenCalled();

    // Hostile getter inside capture-start payload responds invalid without throwing uncaught errors.
    const hostileStartPayload = baseCaptureStart();
    Object.defineProperty(hostileStartPayload, 'title', {
      enumerable: true,
      get() {
        throw new Error('hostile title getter');
      },
    });
    let invalidReply: unknown;
    expect(() =>
      listener(hostileStartPayload, { id: 'ext-offscreen' }, (res) => {
        invalidReply = res;
      }),
    ).not.toThrow();
    expect(invalidReply).toEqual({ ok: false, reason: 'invalid' });

    // TOCTOU getter on type is read once so it cannot flip between branches.
    let typeReads = 0;
    const toctouMsg = { target: 'offscreen' };
    Object.defineProperty(toctouMsg, 'type', {
      enumerable: true,
      get() {
        typeReads += 1;
        return typeReads === 1 ? 'capture-status' : 'capture-stop';
      },
    });
    let toctouReply: unknown;
    expect(
      listener(toctouMsg, { id: 'ext-offscreen' }, (res) => {
        toctouReply = res;
      }),
    ).toBeUndefined();
    expect(typeReads).toBe(1);
    expect(toctouReply).toEqual({ active: false });

    await settle();
  });
});
