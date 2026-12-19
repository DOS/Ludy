// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #10206: offscreen message validation, serialized pause/resume/stop,
// fail-safe bounded ticker, rejection-free onLost with sanitized title, and atomic post-startCapture teardown.
import { afterEach, describe, expect, it, vi } from 'vitest';

type RuntimeListener = (raw: unknown, sender: unknown, respond: (res: unknown) => void) => boolean | undefined;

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

const MEETING_ID_1 = '10206000-0000-4000-8000-000000000001';
const MEETING_ID_2 = '10206000-0000-4000-8000-000000000002';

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
      const respond = (reply: unknown) => {
        resolved = true;
        resolve(reply);
      };
      const handled = listener(msg, { id: senderId }, respond);
      if (!handled && !resolved) resolve(undefined);
    });
}

describe('offscreen hardening (#10206)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../src/capture-run.ts');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('ignores null, undefined, primitive, array, and foreign-sender messages without throwing', async () => {
    vi.resetModules();
    const listeners: RuntimeListener[] = [];

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => ({ ok: false, reason: 'setup' }),
    }));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: async () => undefined,
        onMessage: {
          addListener: (fn: RuntimeListener) => listeners.push(fn),
        },
      },
    });

    await import('../src/offscreen.ts');
    expect(listeners).toHaveLength(1);
    const listener = listeners[0]!;

    const respond = vi.fn();
    const invalidPayloads: unknown[] = [null, undefined, 'capture-status', 42, true, false, Symbol('x'), [], { target: 'other', type: 'capture-status' }];
    for (const payload of invalidPayloads) {
      expect(() => listener(payload, { id: 'ext-offscreen' }, respond)).not.toThrow();
      expect(listener(payload, { id: 'ext-offscreen' }, respond)).toBeUndefined();
    }

    // Foreign extension or missing sender must still be rejected.
    expect(listener({ target: 'offscreen', type: 'capture-status' }, { id: 'foreign-ext' }, respond)).toBeUndefined();
    expect(listener({ target: 'offscreen', type: 'capture-status' }, null, respond)).toBeUndefined();
    expect(respond).not.toHaveBeenCalled();
  });

  it('serializes overlapping capture-pause and capture-resume, drops superseded replies, and synchronizes capture-stop', async () => {
    vi.resetModules();
    const listeners: RuntimeListener[] = [];
    const order: string[] = [];
    let pause1Deferred = createDeferred<{ paused: boolean; elapsedMs: number }>();
    let resumeDeferred = createDeferred<{ paused: boolean; elapsedMs: number; resumedAt: number }>();
    let pauseCount = 0;
    let resumeCount = 0;
    let stopCount = 0;

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => ({
        ok: true,
        running: {
          meetingId: MEETING_ID_1,
          startedAt: 1_700_000_000_000,
          micMissing: false,
          isPaused: () => false,
          elapsedMs: () => 12_000,
          pause: async () => {
            pauseCount += 1;
            const idx = pauseCount;
            order.push(`pause${idx}:start`);
            if (idx === 1) {
              const res = await pause1Deferred.promise;
              order.push(`pause${idx}:end`);
              return res;
            }
            order.push(`pause${idx}:end`);
            return { paused: true, elapsedMs: 12_500 };
          },
          resume: async () => {
            resumeCount += 1;
            const idx = resumeCount;
            order.push(`resume${idx}:start`);
            const res = await resumeDeferred.promise;
            order.push(`resume${idx}:end`);
            return res;
          },
          onLost: () => undefined,
          stop: async () => {
            stopCount += 1;
            order.push(`stop${stopCount}:start`);
            return { uploaded: true, meetingId: MEETING_ID_1 };
          },
        },
      }),
    }));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: async () => undefined,
        onMessage: {
          addListener: (fn: RuntimeListener) => listeners.push(fn),
        },
      },
    });

    await import('../src/offscreen.ts');
    const sendOffscreen = createSendOffscreen(listeners[0]!);
    expect(await sendOffscreen(baseCaptureStart())).toMatchObject({ ok: true, meetingId: MEETING_ID_1 });

    // 1. Overlapping pause + resume: resume waits for pause to settle; superseded pause replies idle.
    const pPause = sendOffscreen({ target: 'offscreen', type: 'capture-pause' });
    const pResume = sendOffscreen({ target: 'offscreen', type: 'capture-resume' });
    await flushMicrotasks();

    expect(order).toEqual(['pause1:start']);
    expect(resumeCount).toBe(0);

    pause1Deferred.resolve({ paused: true, elapsedMs: 12_000 });
    await flushMicrotasks();

    expect(await pPause).toEqual({ ok: false, reason: 'idle' });
    expect(order).toEqual(['pause1:start', 'pause1:end', 'resume1:start']);

    resumeDeferred.resolve({ paused: false, elapsedMs: 12_000, resumedAt: 1_700_000_012_000 });
    expect(await pResume).toEqual({ ok: true, paused: false, elapsedMs: 12_000, resumedAt: 1_700_000_012_000 });
    expect(order).toEqual(['pause1:start', 'pause1:end', 'resume1:start', 'resume1:end']);

    // 2. Three-way overlap: pause-2 runs, resume-2 is skipped while queued, pause-3 runs and wins.
    order.length = 0;
    pause1Deferred = createDeferred<{ paused: boolean; elapsedMs: number }>();
    resumeDeferred = createDeferred<{ paused: boolean; elapsedMs: number; resumedAt: number }>();
    pauseCount = 0;
    resumeCount = 0;

    const pA = sendOffscreen({ target: 'offscreen', type: 'capture-pause' });
    const pB = sendOffscreen({ target: 'offscreen', type: 'capture-resume' });
    const pC = sendOffscreen({ target: 'offscreen', type: 'capture-pause' });
    await flushMicrotasks();

    expect(order).toEqual(['pause1:start']);
    pause1Deferred.resolve({ paused: true, elapsedMs: 12_100 });

    expect(await pA).toEqual({ ok: false, reason: 'idle' });
    expect(await pB).toEqual({ ok: false, reason: 'idle' });
    expect(await pC).toEqual({ ok: true, paused: true, elapsedMs: 12_500 });
    expect(resumeCount).toBe(0);
    expect(order).toEqual(['pause1:start', 'pause1:end', 'pause2:start', 'pause2:end']);

    // 3. capture-stop waits for in-flight pause/resume before invoking running.stop().
    order.length = 0;
    pause1Deferred = createDeferred<{ paused: boolean; elapsedMs: number }>();
    pauseCount = 0;

    const pPauseBeforeStop = sendOffscreen({ target: 'offscreen', type: 'capture-pause' });
    const pQueuedResumeBeforeStop = sendOffscreen({ target: 'offscreen', type: 'capture-resume' });
    await flushMicrotasks();
    expect(order).toEqual(['pause1:start']);

    const pStop = sendOffscreen({ target: 'offscreen', type: 'capture-stop' });
    await flushMicrotasks();

    // running.stop() must NOT run while pause1 is still in-flight.
    expect(stopCount).toBe(0);
    expect(order).toEqual(['pause1:start']);

    pause1Deferred.resolve({ paused: true, elapsedMs: 13_000 });
    expect(await pPauseBeforeStop).toEqual({ ok: false, reason: 'idle' });
    expect(await pQueuedResumeBeforeStop).toEqual({ ok: false, reason: 'idle' });
    expect(await pStop).toEqual({ ok: true, uploaded: true, meetingId: MEETING_ID_1 });
    expect(resumeCount).toBe(0);
    expect(order).toEqual(['pause1:start', 'pause1:end', 'stop1:start']);
  });

  it('guards 1s ticker against invalid elapsedMs, sync throws, and invalidated runtime context', async () => {
    vi.resetModules();
    vi.useFakeTimers();

    const listeners: RuntimeListener[] = [];
    const sentMessages: unknown[] = [];
    let elapsedCalls = 0;
    let elapsedMode: 'valid' | 'zero' | 'negZero' | 'nan' | 'negative' | 'infinity' | 'throw' = 'nan';
    let isPausedThrows = false;
    let sendMessageMode: 'ok' | 'syncThrow' | 'reject' = 'ok';

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => ({
        ok: true,
        running: {
          meetingId: MEETING_ID_1,
          startedAt: 1_700_000_000_000,
          micMissing: false,
          isPaused: () => {
            if (isPausedThrows) throw new Error('isPaused boom');
            return false;
          },
          elapsedMs: () => {
            elapsedCalls += 1;
            if (elapsedMode === 'throw') throw new Error('elapsedMs boom');
            if (elapsedMode === 'nan') return Number.NaN;
            if (elapsedMode === 'negative') return -500;
            if (elapsedMode === 'infinity') return Number.POSITIVE_INFINITY;
            if (elapsedMode === 'zero') return 0;
            if (elapsedMode === 'negZero') return -0;
            return 4_000;
          },
          onLost: () => undefined,
          stop: async () => ({ uploaded: true, meetingId: MEETING_ID_1 }),
        },
      }),
    }));

    const runtimeObj: {
      id: string | undefined;
      sendMessage: (msg: unknown) => Promise<undefined>;
      onMessage: { addListener: (fn: RuntimeListener) => number };
    } = {
      id: 'ext-offscreen',
      sendMessage: (msg: unknown) => {
        if (sendMessageMode === 'syncThrow') throw new Error('Extension context invalidated.');
        if (sendMessageMode === 'reject') return Promise.reject(new Error('Receiving end does not exist.'));
        sentMessages.push(msg);
        return Promise.resolve(undefined);
      },
      onMessage: {
        addListener: (fn: RuntimeListener) => listeners.push(fn),
      },
    };
    vi.stubGlobal('chrome', { runtime: runtimeObj });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      await import('../src/offscreen.ts');
      const sendOffscreen = createSendOffscreen(listeners[0]!);
      expect(await sendOffscreen(baseCaptureStart())).toMatchObject({ ok: true, meetingId: MEETING_ID_1 });

      // Non-finite and negative elapsedMs must be suppressed.
      elapsedMode = 'nan';
      await vi.advanceTimersByTimeAsync(1_050);
      elapsedMode = 'negative';
      await vi.advanceTimersByTimeAsync(1_050);
      elapsedMode = 'infinity';
      await vi.advanceTimersByTimeAsync(1_050);
      expect(sentMessages).toEqual([]);

      // Zero and -0 emit valid non-negative 0 ticks.
      elapsedMode = 'negZero';
      await vi.advanceTimersByTimeAsync(1_050);
      expect(sentMessages).toHaveLength(1);
      expect(Object.is((sentMessages[0] as { elapsedMs: number }).elapsedMs, 0)).toBe(true);

      // Synchronous throws from isPaused, elapsedMs, and sendMessage must not crash or reject unhandled.
      isPausedThrows = true;
      elapsedMode = 'valid';
      await vi.advanceTimersByTimeAsync(1_050);
      expect(sentMessages.at(-1)).toEqual({ type: 'tick', elapsedMs: 4_000 });

      isPausedThrows = false;
      elapsedMode = 'throw';
      const countBeforeThrow = sentMessages.length;
      await vi.advanceTimersByTimeAsync(1_050);
      expect(sentMessages).toHaveLength(countBeforeThrow);

      elapsedMode = 'valid';
      sendMessageMode = 'syncThrow';
      await vi.advanceTimersByTimeAsync(1_050);
      sendMessageMode = 'reject';
      await vi.advanceTimersByTimeAsync(1_050);
      expect(sentMessages).toHaveLength(countBeforeThrow);

      // Ticker still works once transient errors clear.
      sendMessageMode = 'ok';
      await vi.advanceTimersByTimeAsync(1_050);
      expect(sentMessages.at(-1)).toEqual({ type: 'tick', elapsedMs: 4_000 });

      // Removing chrome.runtime.id clears the interval so it stops firing completely.
      runtimeObj.id = undefined;
      const callsBeforeGone = elapsedCalls;
      await vi.advanceTimersByTimeAsync(3_500);
      expect(elapsedCalls).toBe(callsBeforeGone);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('sanitizes control/bidi chars from lost titles and never triggers unhandled rejections when sendMessage throws synchronously', async () => {
    vi.resetModules();
    const listeners: RuntimeListener[] = [];
    const sentMessages: unknown[] = [];
    const lostHolder: { cb: ((reason: 'tab_closed' | 'unknown' | 'storage_full') => void) | null } = { cb: null };
    let throwOnSend = false;

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => ({
        ok: true,
        running: {
          meetingId: MEETING_ID_1,
          startedAt: 1_700_000_000_000,
          micMissing: false,
          elapsedMs: () => 3_000,
          onLost: (cb: (reason: 'tab_closed' | 'unknown' | 'storage_full') => void) => {
            lostHolder.cb = cb;
          },
          stop: async () => ({ uploaded: true, meetingId: MEETING_ID_1 }),
        },
      }),
    }));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: (msg: unknown) => {
          if (throwOnSend) throw new Error('Extension context invalidated.');
          sentMessages.push(msg);
          return Promise.resolve(undefined);
        },
        onMessage: {
          addListener: (fn: RuntimeListener) => listeners.push(fn),
        },
      },
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const mod = await import('../src/offscreen.ts');
      expect(mod.sanitizeLostTitle('  Weekly\u0000\u0007\u001f\u007f\u009f \u202e\u2066Sync\u2069\r\n\tQ4  ')).toBe('Weekly Sync Q4');

      const sendOffscreen = createSendOffscreen(listeners[0]!);
      expect(
        await sendOffscreen(baseCaptureStart({ title: '  Weekly\u0007\u202e   \tSync\u2066\u009f  ' })),
      ).toMatchObject({ ok: true, meetingId: MEETING_ID_1 });

      lostHolder.cb?.('tab_closed');
      await settle();

      expect(sentMessages).toContainEqual({
        type: 'lost',
        reason: 'tab_closed',
        meetingId: MEETING_ID_1,
        title: 'Weekly Sync',
        uploaded: true,
      });

      // Second capture where chrome.runtime.sendMessage throws synchronously on lost.
      throwOnSend = true;
      expect(await sendOffscreen(baseCaptureStart({ streamId: 'stream-2', title: 'Teardown Sync' }))).toMatchObject({
        ok: true,
        meetingId: MEETING_ID_1,
      });
      lostHolder.cb?.('unknown');
      await settle();

      expect(unhandled).toEqual([]);
      expect(await sendOffscreen({ target: 'offscreen', type: 'capture-status' })).toEqual({ active: false });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('tears down current and stops running when post-startCapture setup throws, and guards capture-status isPaused()', async () => {
    vi.resetModules();
    vi.useFakeTimers();

    const listeners: RuntimeListener[] = [];
    const sentMessages: unknown[] = [];
    let startAttempt = 0;
    let firstStopCalls = 0;

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => {
        startAttempt += 1;
        if (startAttempt === 1) {
          return {
            ok: true,
            running: {
              meetingId: MEETING_ID_1,
              startedAt: 1_700_000_000_000,
              micMissing: false,
              elapsedMs: () => 1_000,
              onLost: () => {
                throw new Error('onLost registration failed');
              },
              stop: async () => {
                firstStopCalls += 1;
                throw new Error('best-effort stop rejection');
              },
            },
          };
        }
        return {
          ok: true,
          running: {
            meetingId: MEETING_ID_2,
            startedAt: 1_700_000_005_000,
            micMissing: false,
            isPaused: () => {
              throw new Error('isPaused crashed');
            },
            elapsedMs: () => 2_000,
            onLost: () => undefined,
            stop: async () => ({ uploaded: true, meetingId: MEETING_ID_2 }),
          },
        };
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

    // First capture fails during running.onLost registration: must clean up current, stop running, and not wedge in busy.
    expect(await sendOffscreen(baseCaptureStart({ streamId: 'stream-throw-setup' }))).toEqual({
      ok: false,
      reason: 'setup',
    });
    expect(firstStopCalls).toBe(1);
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-status' })).toEqual({ active: false });

    await vi.advanceTimersByTimeAsync(2_100);
    expect(sentMessages).toEqual([]);

    // Next capture starts cleanly with isolated meetingId.
    expect(await sendOffscreen(baseCaptureStart({ streamId: 'stream-clean' }))).toMatchObject({
      ok: true,
      meetingId: MEETING_ID_2,
    });

    // Throwing isPaused() in capture-status must not crash and must default paused to false.
    let statusReply: unknown;
    expect(() =>
      listeners[0]!({ target: 'offscreen', type: 'capture-status' }, { id: 'ext-offscreen' }, (res) => {
        statusReply = res;
      }),
    ).not.toThrow();
    expect(statusReply).toEqual({ active: true, meetingId: MEETING_ID_2, paused: false });
  });
});
