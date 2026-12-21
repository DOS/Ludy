// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit tests for desktop in-memory live quick-note retry queue hardening (#10080, #10534):
// callback isolation, clear() flush dropped reporting & pendingCount(), terminal 401/403/404 halt latching,
// backoff/option bounds, payload validation, entry snapshotting/sanitization, and concurrent flush accounting.
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_BACKOFF_DELAY_MS,
  MAX_BASE_BACKOFF_MS,
  MAX_DEFERRED_CAP,
  MAX_RETRIES_CAP,
  createLiveNoteQueue,
  isTransientLiveNoteError,
  type LiveNoteEntry,
} from '../src/capture/live-note-queue.ts';
import { DesktopApiError } from '../src/server-api.ts';

const UPDATED_AT = '2026-12-19T01:40:00.000Z';

describe('live-note-queue callback isolation (#10080)', () => {
  it('never retries or duplicates a saved note when onSaved throws synchronously', async () => {
    let sendCalls = 0;
    const errors: Array<{ code: string; status: number | null }> = [];
    const queue = createLiveNoteQueue({
      maxRetries: 3,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        sendCalls += 1;
        return { updatedAt: UPDATED_AT };
      },
      onSaved: () => {
        throw new Error('UI pill crashed');
      },
      onError: (code, status) => {
        errors.push({ code, status });
      },
    });

    const res = await queue.enqueue({ elapsedSeconds: 12, text: 'Save once', isBookmark: false });
    expect(res).toEqual({ ok: true, elapsedSeconds: 12, saved: true, updatedAt: UPDATED_AT });
    expect(sendCalls).toBe(1);
    expect(errors).toEqual([]);
    expect(queue.pendingCount()).toBe(0);
  });

  it('flushes all deferred notes cleanly even when onSaved throws synchronously for each item', async () => {
    let offline = true;
    const sent: number[] = [];
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        if (offline) throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        sent.push(entry.elapsedSeconds);
        return { updatedAt: UPDATED_AT };
      },
      onSaved: () => {
        throw new Error('UI callback boom');
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'n1', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'n2', isBookmark: false });
    expect(queue.pendingCount()).toBe(2);

    offline = false;
    const flushed = await queue.flush();
    expect(flushed).toEqual({ flushed: 2, dropped: 0 });
    expect(sent).toEqual([10, 20]);
    expect(queue.pendingCount()).toBe(0);
  });

  it('continues retryDeferredPass and preserves transient deferrals when onError throws synchronously', async () => {
    let phase: 'defer' | 'flush' = 'defer';
    const sentInFlush: number[] = [];
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        sentInFlush.push(entry.elapsedSeconds);
        if (entry.elapsedSeconds === 10) {
          throw new DesktopApiError('NOTES_TOO_LONG', 422, 'Too long');
        }
        return { updatedAt: UPDATED_AT };
      },
      onError: () => {
        throw new Error('Logger threw');
      },
    });

    const d1 = await queue.enqueue({ elapsedSeconds: 10, text: 'bad', isBookmark: false });
    const d2 = await queue.enqueue({ elapsedSeconds: 20, text: 'good', isBookmark: false });
    expect(d1).toEqual({ ok: false, elapsedSeconds: 10, code: 'UNAVAILABLE', transient: true });
    expect(d2).toEqual({ ok: false, elapsedSeconds: 20, code: 'UNAVAILABLE', transient: true });
    expect(queue.pendingCount()).toBe(2);

    phase = 'flush';
    const flushed = await queue.flush();
    expect(flushed).toEqual({ flushed: 1, dropped: 1 });
    expect(sentInFlush).toEqual([10, 20]);
    expect(queue.pendingCount()).toBe(0);
  });
});

describe('live-note-queue clear() flush dropped reporting and pendingCount() (#10080)', () => {
  it('reports discarded deferred items to a waiting flush() caller and zeroes pendingCount() immediately on clear()', async () => {
    let phase: 'defer' | 'hang' = 'defer';
    let releaseHungSend: (() => void) | null = null;
    let hungStarted = false;

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (_entry, signal) => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        hungStarted = true;
        return await new Promise<{ updatedAt: string }>((resolve, reject) => {
          releaseHungSend = () => resolve({ updatedAt: UPDATED_AT });
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      },
    });

    // Queue 2 deferred entries while offline.
    await queue.enqueue({ elapsedSeconds: 10, text: 'first', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'second', isBookmark: false });
    expect(queue.pendingCount()).toBe(2);

    // Start a 3rd enqueue that hangs while trying to drain deferred item 10s (deferred holds [20s]).
    // Wait until it is in flight, then chain flush() while waiting on the tail.
    phase = 'hang';
    const inflight = queue.enqueue({ elapsedSeconds: 30, text: 'third', isBookmark: false });
    await vi.waitFor(() => expect(hungStarted).toBe(true));

    const waitingFlush = queue.flush();

    // clear() must zero pendingCount() immediately (before aborted promises unwind) and report the discarded deferred item.
    queue.clear();
    expect(queue.pendingCount()).toBe(0);
    expect(await waitingFlush).toEqual({ flushed: 0, dropped: 1 });
    expect(await inflight).toEqual({ ok: false, elapsedSeconds: 30, code: 'CANCELLED', transient: false });

    // A second clear() is idempotent and a post-clear flush() reports zero dropped.
    queue.clear();
    expect(await queue.flush()).toEqual({ flushed: 0, dropped: 0 });
    expect(releaseHungSend).not.toBeNull();
  });

  it('reports all discarded deferred items when clear() runs synchronously while flush() is queued on tail', async () => {
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'a', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'b', isBookmark: false });
    expect(queue.pendingCount()).toBe(2);

    const flushPromise = queue.flush();
    queue.clear();
    expect(queue.pendingCount()).toBe(0);
    expect(await flushPromise).toEqual({ flushed: 0, dropped: 2 });
  });

  it('reports flushed and remaining discarded items accurately when clear() fires mid-flight inside flush()', async () => {
    let phase: 'defer' | 'flush' = 'defer';
    let secondInFlight = false;

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry, signal) => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        if (entry.elapsedSeconds === 10) {
          return { updatedAt: UPDATED_AT };
        }
        secondInFlight = true;
        return await new Promise<{ updatedAt: string }>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'saved-during-flush', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'aborted-mid-flush', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 30, text: 'still-deferred', isBookmark: false });

    phase = 'flush';
    const flushPromise = queue.flush();
    await vi.waitFor(() => expect(secondInFlight).toBe(true));

    queue.clear();
    expect(queue.pendingCount()).toBe(0);
    // 10s flushed, 20s cancelled mid-flight + 30s cleared from deferred = 2 dropped.
    expect(await flushPromise).toEqual({ flushed: 1, dropped: 2 });
  });
});

describe('live-note-queue terminal session/meeting error halt (#10080)', () => {
  for (const { status, code } of [
    { status: 401, code: 'UNAUTHORIZED' },
    { status: 403, code: 'FORBIDDEN' },
    { status: 404, code: 'MEETING_NOT_FOUND' },
  ]) {
    it(`halts retryDeferredPass on HTTP ${status}, clears deferred buffer, and avoids retry storms`, async () => {
      let phase: 'defer' | 'terminal' = 'defer';
      const flushAttempts: number[] = [];
      const flushErrors: Array<{ code: string; status: number | null }> = [];

      const queue = createLiveNoteQueue({
        maxRetries: 0,
        baseBackoffMs: 1,
        sleep: async () => undefined,
        send: async (entry) => {
          if (phase === 'defer') {
            throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
          }
          flushAttempts.push(entry.elapsedSeconds);
          throw new DesktopApiError(code, status, `Terminal ${status}`);
        },
        onError: (errCode, errStatus) => {
          if (phase === 'terminal') {
            flushErrors.push({ code: errCode, status: errStatus });
          }
        },
      });

      await queue.enqueue({ elapsedSeconds: 10, text: 'secret-1', isBookmark: false });
      await queue.enqueue({ elapsedSeconds: 20, text: 'secret-2', isBookmark: false });
      await queue.enqueue({ elapsedSeconds: 30, text: 'secret-3', isBookmark: false });
      await queue.enqueue({ elapsedSeconds: 40, text: 'secret-4', isBookmark: false });
      expect(queue.pendingCount()).toBe(4);

      phase = 'terminal';
      const res = await queue.flush();
      expect(res).toEqual({ flushed: 0, dropped: 4 });
      expect(flushAttempts).toEqual([10]);
      expect(flushErrors).toEqual([{ code, status }]);
      expect(queue.pendingCount()).toBe(0);

      // Subsequent flush has nothing left to send.
      expect(await queue.flush()).toEqual({ flushed: 0, dropped: 0 });
      expect(flushAttempts).toEqual([10]);
    });
  }

  it('accumulates prior 422 drops with remaining items halted by 401 and skips sending triggering enqueue()', async () => {
    let phase: 'defer' | 'drain' = 'defer';
    const drainCalls: number[] = [];

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        drainCalls.push(entry.elapsedSeconds);
        if (entry.elapsedSeconds === 10) {
          throw new DesktopApiError('NOTES_TOO_LONG', 422, 'Item error');
        }
        throw new DesktopApiError('UNAUTHORIZED', 401, 'Session expired');
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'item-422', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'hits-401', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 30, text: 'never-sent', isBookmark: false });

    phase = 'drain';
    const outcome = await queue.enqueue({ elapsedSeconds: 40, text: 'new-entry', isBookmark: false });
    expect(outcome).toEqual({ ok: false, elapsedSeconds: 40, code: 'UNAUTHORIZED', transient: false });
    // 10s (422) -> 20s (401 halt); 30s and triggering 40s are never sent.
    expect(drainCalls).toEqual([10, 20]);
    expect(queue.pendingCount()).toBe(0);
  });

  it('preserves exact dropped count if onError triggers clear() synchronously on 401 during flush()', async () => {
    let phase: 'defer' | 'flush' = 'defer';
    let queueRef!: ReturnType<typeof createLiveNoteQueue>;

    queueRef = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        throw new DesktopApiError('UNAUTHORIZED', 401, 'Revoked');
      },
      onError: (_code, status) => {
        if (status === 401) {
          queueRef.clear();
        }
      },
    });

    await queueRef.enqueue({ elapsedSeconds: 10, text: 'a', isBookmark: false });
    await queueRef.enqueue({ elapsedSeconds: 20, text: 'b', isBookmark: false });
    await queueRef.enqueue({ elapsedSeconds: 30, text: 'c', isBookmark: false });

    phase = 'flush';
    const res = await queueRef.flush();
    expect(res).toEqual({ flushed: 0, dropped: 3 });
    expect(queueRef.pendingCount()).toBe(0);
  });
});

describe('live-note-queue option normalization and maxDeferred bounds (#10080)', () => {
  it('honors maxDeferred === 0 by never storing failed entries in deferred', async () => {
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      maxDeferred: 0,
      sleep: async () => undefined,
      send: async () => {
        throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
      },
    });

    const first = await queue.enqueue({ elapsedSeconds: 10, text: 'drop-me', isBookmark: false });
    const second = await queue.enqueue({ elapsedSeconds: 20, text: 'drop-me-too', isBookmark: false });
    expect(first).toEqual({ ok: false, elapsedSeconds: 10, code: 'UNAVAILABLE', transient: true });
    expect(second).toEqual({ ok: false, elapsedSeconds: 20, code: 'UNAVAILABLE', transient: true });
    expect(queue.pendingCount()).toBe(0);
    expect(await queue.flush()).toEqual({ flushed: 0, dropped: 0 });
  });

  it('clamps negative and fractional options safely and evicts oldest items beyond maxDeferred', async () => {
    let attempts = 0;
    const sleepDelays: number[] = [];
    const negativeQueue = createLiveNoteQueue({
      maxRetries: -5,
      baseBackoffMs: -100,
      maxDeferred: -3,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
      send: async () => {
        attempts += 1;
        throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
      },
    });

    await negativeQueue.enqueue({ elapsedSeconds: 5, text: 'neg', isBookmark: false });
    expect(attempts).toBe(1);
    expect(sleepDelays).toEqual([]);
    expect(negativeQueue.pendingCount()).toBe(0);

    // Fractional maxRetries (1.9 -> 1) and maxDeferred (2.8 -> 2) with eviction of oldest deferred item.
    let offline = true;
    const delivered: number[] = [];
    const retryDelays: number[] = [];
    let callCount = 0;
    const boundedQueue = createLiveNoteQueue({
      maxRetries: 1.9,
      baseBackoffMs: 12.7,
      maxDeferred: 2.8,
      sleep: async (ms) => {
        retryDelays.push(ms);
      },
      send: async (entry) => {
        callCount += 1;
        if (offline) throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        delivered.push(entry.elapsedSeconds);
        return { updatedAt: UPDATED_AT };
      },
    });

    await boundedQueue.enqueue({ elapsedSeconds: 10, text: 'oldest', isBookmark: false });
    // 1 initial + 1 retry (Math.floor(1.9) === 1), backoff Math.floor(12.7) === 12.
    expect(callCount).toBe(2);
    expect(retryDelays).toEqual([12]);

    await boundedQueue.enqueue({ elapsedSeconds: 20, text: 'middle', isBookmark: false });
    await boundedQueue.enqueue({ elapsedSeconds: 30, text: 'newest', isBookmark: false });
    expect(boundedQueue.pendingCount()).toBe(2);

    offline = false;
    expect(await boundedQueue.flush()).toEqual({ flushed: 2, dropped: 0 });
    expect(delivered).toEqual([20, 30]);
  });

  it('falls back to safe defaults for non-finite options (NaN, Infinity, -Infinity)', async () => {
    const delays: number[] = [];
    let attempts = 0;
    const queue = createLiveNoteQueue({
      maxRetries: Number.POSITIVE_INFINITY,
      baseBackoffMs: Number.NaN,
      maxDeferred: Number.NEGATIVE_INFINITY,
      sleep: async (ms) => {
        delays.push(ms);
      },
      send: async () => {
        attempts += 1;
        throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
      },
    });

    await queue.enqueue({ elapsedSeconds: 15, text: 'non-finite', isBookmark: false });
    // Default maxRetries is 3 -> 4 total attempts; default baseBackoffMs is 500 -> [500, 1000, 2000]; default maxDeferred is 50 -> deferred.
    expect(attempts).toBe(4);
    expect(delays).toEqual([500, 1000, 2000]);
    expect(queue.pendingCount()).toBe(1);
  });
});

describe('live-note-queue terminal halt latching across enqueue() and flush() (#10534)', () => {
  for (const { status, code } of [
    { status: 401, code: 'UNAUTHORIZED' },
    { status: 403, code: 'FORBIDDEN' },
    { status: 404, code: 'MEETING_NOT_FOUND' },
  ]) {
    it(`latches terminal HTTP ${status} from empty-deferred enqueue() and halts all subsequent enqueue() and flush() calls`, async () => {
      let sendCalls = 0;
      const errors: Array<{ code: string; status: number | null }> = [];
      const queue = createLiveNoteQueue({
        maxRetries: 2,
        baseBackoffMs: 1,
        sleep: async () => undefined,
        send: async () => {
          sendCalls += 1;
          throw new DesktopApiError(code, status, `Terminal ${status}`);
        },
        onError: (errCode, errStatus) => {
          errors.push({ code: errCode, status: errStatus });
        },
      });

      const first = await queue.enqueue({ elapsedSeconds: 10, text: 'first', isBookmark: false });
      expect(first).toEqual({ ok: false, elapsedSeconds: 10, code, transient: false });
      expect(sendCalls).toBe(1);
      expect(errors).toEqual([{ code, status }]);

      // Subsequent enqueue() and flush() short-circuit immediately without hitting options.send or re-firing onError.
      const second = await queue.enqueue({ elapsedSeconds: 20, text: 'second', isBookmark: false });
      expect(second).toEqual({ ok: false, elapsedSeconds: 20, code, transient: false });
      expect(await queue.flush()).toEqual({ flushed: 0, dropped: 0 });
      expect(sendCalls).toBe(1);
      expect(errors).toEqual([{ code, status }]);
      expect(queue.pendingCount()).toBe(0);

      // clear() transitions the queue cleanly to cancelled state.
      queue.clear();
      const afterClear = await queue.enqueue({ elapsedSeconds: 30, text: 'third', isBookmark: false });
      expect(afterClear).toEqual({ ok: false, elapsedSeconds: 30, code: 'CANCELLED', transient: false });
      expect(await queue.flush()).toEqual({ flushed: 0, dropped: 0 });
      expect(sendCalls).toBe(1);
    });
  }

  it('halts already-queued concurrent enqueue() and flush() calls after an in-flight terminal 401', async () => {
    let releaseFirst!: () => void;
    let firstStarted = false;
    const sent: number[] = [];

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        sent.push(entry.elapsedSeconds);
        firstStarted = true;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        throw new DesktopApiError('UNAUTHORIZED', 401, 'Session revoked');
      },
    });

    const p1 = queue.enqueue({ elapsedSeconds: 10, text: 'one', isBookmark: false });
    await vi.waitFor(() => expect(firstStarted).toBe(true));

    const p2 = queue.enqueue({ elapsedSeconds: 20, text: 'two', isBookmark: false });
    const f1 = queue.flush();

    releaseFirst();

    expect(await p1).toEqual({ ok: false, elapsedSeconds: 10, code: 'UNAUTHORIZED', transient: false });
    expect(await p2).toEqual({ ok: false, elapsedSeconds: 20, code: 'UNAUTHORIZED', transient: false });
    expect(await f1).toEqual({ flushed: 0, dropped: 0 });
    expect(sent).toEqual([10]);
    expect(queue.pendingCount()).toBe(0);
  });

  it('latches terminal error from flush() retryDeferredPass so later enqueue() calls never send', async () => {
    let phase: 'defer' | 'terminal' = 'defer';
    const terminalAttempts: number[] = [];

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        terminalAttempts.push(entry.elapsedSeconds);
        throw new DesktopApiError('MEETING_NOT_FOUND', 404, 'Deleted');
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'd1', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'd2', isBookmark: false });

    phase = 'terminal';
    expect(await queue.flush()).toEqual({ flushed: 0, dropped: 2 });
    expect(terminalAttempts).toEqual([10]);

    const late = await queue.enqueue({ elapsedSeconds: 30, text: 'late', isBookmark: false });
    expect(late).toEqual({ ok: false, elapsedSeconds: 30, code: 'MEETING_NOT_FOUND', transient: false });
    expect(await queue.flush()).toEqual({ flushed: 0, dropped: 0 });
    expect(terminalAttempts).toEqual([10]);
  });
});

describe('live-note-queue retry, backoff, timer, and deferred upper bounds (#10534)', () => {
  it('caps large maxRetries, baseBackoffMs, computed retry delays, and maxDeferred', async () => {
    const delays: number[] = [];
    let attempts = 0;
    const queue = createLiveNoteQueue({
      maxRetries: 50,
      baseBackoffMs: 1_000_000_000,
      maxDeferred: 10_000,
      sleep: async (ms) => {
        delays.push(ms);
      },
      send: async () => {
        attempts += 1;
        throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
      },
    });

    await queue.enqueue({ elapsedSeconds: 5, text: 'huge-backoff', isBookmark: false });
    expect(attempts).toBe(MAX_RETRIES_CAP + 1);
    expect(delays).toHaveLength(MAX_RETRIES_CAP);
    expect(delays[0]).toBe(MAX_BASE_BACKOFF_MS);
    for (const d of delays) {
      expect(Number.isFinite(d)).toBe(true);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(MAX_BACKOFF_DELAY_MS);
    }

    // Verify maxDeferred is capped at MAX_DEFERRED_CAP.
    const capQueue = createLiveNoteQueue({
      maxRetries: 0,
      maxDeferred: MAX_DEFERRED_CAP + 250,
      sleep: async () => undefined,
      send: async () => {
        throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
      },
    });
    for (let i = 0; i < MAX_DEFERRED_CAP + 25; i += 1) {
      await capQueue.enqueue({ elapsedSeconds: i, text: `n-${i}`, isBookmark: false });
    }
    expect(capQueue.pendingCount()).toBe(MAX_DEFERRED_CAP);
  });

  it('clamps defaultSleep setTimeout delays well below 32-bit timer overflow', async () => {
    vi.useFakeTimers();
    try {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      let attempts = 0;
      const queue = createLiveNoteQueue({
        maxRetries: 50,
        baseBackoffMs: 2_147_483_648,
        send: async () => {
          attempts += 1;
          if (attempts <= 2) {
            throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
          }
          return { updatedAt: UPDATED_AT };
        },
      });

      const pending = queue.enqueue({ elapsedSeconds: 12, text: 'timer-safe', isBookmark: false });
      await vi.advanceTimersByTimeAsync(MAX_BASE_BACKOFF_MS);
      await vi.advanceTimersByTimeAsync(MAX_BACKOFF_DELAY_MS);
      const outcome = await pending;

      expect(outcome).toEqual({ ok: true, elapsedSeconds: 12, saved: true, updatedAt: UPDATED_AT });
      expect(attempts).toBe(3);
      const observedDelays = setTimeoutSpy.mock.calls.map((call) => Number(call[1]));
      expect(observedDelays).toEqual([MAX_BASE_BACKOFF_MS, MAX_BACKOFF_DELAY_MS]);
      for (const delay of observedDelays) {
        expect(delay).toBeLessThanOrEqual(MAX_BACKOFF_DELAY_MS);
        expect(delay).toBeLessThan(2_147_483_647);
      }
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});

describe('live-note-queue send() payload validation (#10534)', () => {
  it('treats malformed send() payloads as saved with empty updatedAt instead of misreporting NETWORK_ERROR', async () => {
    const hostilePayload = Object.defineProperty({}, 'updatedAt', {
      enumerable: true,
      get() {
        throw new Error('getter blew up');
      },
    });
    const responses: unknown[] = [null, undefined, 'not-an-object', 42, {}, { updatedAt: 12345 }, hostilePayload];
    let idx = 0;
    const savedTimestamps: string[] = [];
    const errors: Array<{ code: string; status: number | null }> = [];

    const queue = createLiveNoteQueue({
      maxRetries: 2,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        const res = responses[idx];
        idx += 1;
        return res as { updatedAt: string };
      },
      onSaved: (_entry, updatedAt) => {
        savedTimestamps.push(updatedAt);
      },
      onError: (code, status) => {
        errors.push({ code, status });
      },
    });

    for (let i = 0; i < responses.length; i += 1) {
      const res = await queue.enqueue({ elapsedSeconds: i + 1, text: `m-${i}`, isBookmark: false });
      expect(res).toEqual({ ok: true, elapsedSeconds: i + 1, saved: true, updatedAt: '' });
    }
    expect(idx).toBe(responses.length);
    expect(savedTimestamps).toEqual(Array(responses.length).fill(''));
    expect(errors).toEqual([]);
    expect(queue.pendingCount()).toBe(0);
  });
});

describe('live-note-queue entry snapshotting, sanitization, and cross-realm AbortError (#10534)', () => {
  it('snapshots entry at enqueue() time so caller mutations cannot alter queued text or elapsedSeconds', async () => {
    let releaseFirst!: () => void;
    let firstInFlight = false;
    const received: LiveNoteEntry[] = [];
    const saved: LiveNoteEntry[] = [];

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        received.push({ ...entry });
        if (entry.elapsedSeconds === 10) {
          firstInFlight = true;
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        // Mutating the entry inside send() must not corrupt the snapshot passed to onSaved.
        entry.text = 'mutated-by-send';
        entry.elapsedSeconds = 9999;
        return { updatedAt: UPDATED_AT };
      },
      onSaved: (entry) => {
        saved.push({ ...entry });
      },
    });

    const firstPromise = queue.enqueue({ elapsedSeconds: 10, text: 'first', isBookmark: false });
    await vi.waitFor(() => expect(firstInFlight).toBe(true));

    const mutableEntry: LiveNoteEntry = { elapsedSeconds: 25, text: 'original-note', isBookmark: false };
    const secondPromise = queue.enqueue(mutableEntry);

    // Caller mutates the object immediately after enqueue().
    mutableEntry.elapsedSeconds = 777;
    mutableEntry.text = 'corrupted-by-caller';
    mutableEntry.isBookmark = true;

    releaseFirst();

    expect(await firstPromise).toEqual({ ok: true, elapsedSeconds: 10, saved: true, updatedAt: UPDATED_AT });
    expect(await secondPromise).toEqual({ ok: true, elapsedSeconds: 25, saved: true, updatedAt: UPDATED_AT });
    expect(received).toEqual([
      { elapsedSeconds: 10, text: 'first', isBookmark: false },
      { elapsedSeconds: 25, text: 'original-note', isBookmark: false },
    ]);
    expect(saved).toEqual([
      { elapsedSeconds: 10, text: 'first', isBookmark: false },
      { elapsedSeconds: 25, text: 'original-note', isBookmark: false },
    ]);
  });

  it('sanitizes non-finite/negative/fractional elapsedSeconds and coerces non-string text defensively', async () => {
    const sent: LiveNoteEntry[] = [];
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        sent.push(entry);
        return { updatedAt: UPDATED_AT };
      },
    });

    const r1 = await queue.enqueue({ elapsedSeconds: Number.NaN, text: 12345 as unknown as string, isBookmark: false });
    const r2 = await queue.enqueue({ elapsedSeconds: Number.NEGATIVE_INFINITY, isBookmark: true });
    const r3 = await queue.enqueue({ elapsedSeconds: -42, text: null as unknown as string, isBookmark: true });
    const r4 = await queue.enqueue({ elapsedSeconds: -0, text: 'neg-zero', isBookmark: false });
    const r5 = await queue.enqueue({ elapsedSeconds: 19.9, text: 'fractional', isBookmark: false });

    expect(r1).toEqual({ ok: true, elapsedSeconds: 0, saved: true, updatedAt: UPDATED_AT });
    expect(r2).toEqual({ ok: true, elapsedSeconds: 0, saved: true, updatedAt: UPDATED_AT });
    expect(r3).toEqual({ ok: true, elapsedSeconds: 0, saved: true, updatedAt: UPDATED_AT });
    expect(Object.is(r4.elapsedSeconds, 0)).toBe(true);
    expect(r5).toEqual({ ok: true, elapsedSeconds: 19, saved: true, updatedAt: UPDATED_AT });

    expect(sent).toEqual([
      { elapsedSeconds: 0, text: '12345', isBookmark: false },
      { elapsedSeconds: 0, isBookmark: true },
      { elapsedSeconds: 0, isBookmark: true },
      { elapsedSeconds: 0, text: 'neg-zero', isBookmark: false },
      { elapsedSeconds: 19, text: 'fractional', isBookmark: false },
    ]);

    // Sanitized elapsedSeconds also applies on post-clear short-circuit.
    queue.clear();
    const afterClear = await queue.enqueue({ elapsedSeconds: Number.POSITIVE_INFINITY, text: 'x', isBookmark: false });
    expect(afterClear).toEqual({ ok: false, elapsedSeconds: 0, code: 'CANCELLED', transient: false });
  });

  it('detects cross-realm and plain AbortError objects as non-transient in isTransientLiveNoteError and enqueue()', async () => {
    const crossRealmAbort = runInNewContext("Object.assign(new Error('Aborted'), { name: 'AbortError' })") as unknown;
    const crossRealmAbortCode = runInNewContext("Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' })") as unknown;
    expect(crossRealmAbort instanceof Error).toBe(false);
    expect(crossRealmAbortCode instanceof Error).toBe(false);
    expect(isTransientLiveNoteError(crossRealmAbort)).toBe(false);
    expect(isTransientLiveNoteError(crossRealmAbortCode)).toBe(false);
    expect(isTransientLiveNoteError({ name: 'AbortError' })).toBe(false);
    expect(isTransientLiveNoteError({ code: 'ABORT_ERR' })).toBe(false);
    expect(isTransientLiveNoteError(new TypeError('network down'))).toBe(true);

    let sendCalls = 0;
    const queue = createLiveNoteQueue({
      maxRetries: 3,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        sendCalls += 1;
        throw crossRealmAbort;
      },
    });

    const outcome = await queue.enqueue({ elapsedSeconds: 8, text: 'abort-cross-realm', isBookmark: false });
    expect(outcome).toEqual({ ok: false, elapsedSeconds: 8, code: 'NETWORK_ERROR', transient: false });
    expect(sendCalls).toBe(1);
    expect(queue.pendingCount()).toBe(0);
  });
});

describe('live-note-queue concurrent flush() accounting and AbortSignal guards (#10534)', () => {
  it('consumes clearedDroppedCount once across concurrent queued flush() calls when clear() runs', async () => {
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'a', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'b', isBookmark: false });
    expect(queue.pendingCount()).toBe(2);

    const f1 = queue.flush();
    const f2 = queue.flush();
    const f3 = queue.flush();

    queue.clear();

    const [r1, r2, r3] = await Promise.all([f1, f2, f3]);
    expect(r1).toEqual({ flushed: 0, dropped: 2 });
    expect(r2).toEqual({ flushed: 0, dropped: 0 });
    expect(r3).toEqual({ flushed: 0, dropped: 0 });
    expect(queue.pendingCount()).toBe(0);
  });

  it('preserves FIFO dropped attribution when the first concurrent flush() passes an AbortSignal and the second does not', async () => {
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'a', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'b', isBookmark: false });

    const callerCtrl = new AbortController();
    const f1 = queue.flush(callerCtrl.signal);
    const f2 = queue.flush();

    queue.clear();

    const [r1, r2] = await Promise.all([f1, f2]);
    expect(r1).toEqual({ flushed: 0, dropped: 2 });
    expect(r2).toEqual({ flushed: 0, dropped: 0 });
  });

  it('attributes clearedDroppedCount to the active mid-flight flush() without double-counting a queued second flush()', async () => {
    let phase: 'defer' | 'flush' = 'defer';
    let secondInFlight = false;

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry, signal) => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        if (entry.elapsedSeconds === 10) {
          return { updatedAt: UPDATED_AT };
        }
        secondInFlight = true;
        return await new Promise<{ updatedAt: string }>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'flushed-item', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'in-flight-item', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 30, text: 'deferred-item', isBookmark: false });

    phase = 'flush';
    const activeFlush = queue.flush();
    await vi.waitFor(() => expect(secondInFlight).toBe(true));

    const queuedFlush = queue.flush();
    queue.clear();

    const [activeRes, queuedRes] = await Promise.all([activeFlush, queuedFlush]);
    expect(activeRes).toEqual({ flushed: 1, dropped: 2 });
    expect(queuedRes).toEqual({ flushed: 0, dropped: 0 });
  });

  it('guards AbortSignal.any against undefined, null, invalid objects, and duck-typed signals', async () => {
    let offline = true;
    const delivered: number[] = [];
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        if (offline) throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        delivered.push(entry.elapsedSeconds);
        return { updatedAt: UPDATED_AT };
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'invalid-signal-safe', isBookmark: false });
    offline = false;

    // Passing invalid non-AbortSignal values must not throw TypeError from AbortSignal.any.
    expect(await queue.flush({} as unknown as AbortSignal)).toEqual({ flushed: 1, dropped: 0 });
    expect(await queue.flush(null as unknown as AbortSignal)).toEqual({ flushed: 0, dropped: 0 });
    expect(await queue.flush('not-a-signal' as unknown as AbortSignal)).toEqual({ flushed: 0, dropped: 0 });
    expect(delivered).toEqual([10]);

    // Duck-typed AbortSignal rejected by native AbortSignal.any falls back cleanly and honors abort.
    const listeners = new Set<() => void>();
    const duckSignal = {
      aborted: false,
      reason: undefined as unknown,
      addEventListener: (_type: string, fn: () => void) => {
        listeners.add(fn);
      },
      removeEventListener: (_type: string, fn: () => void) => {
        listeners.delete(fn);
      },
    };
    let sendStarted = false;
    const duckQueue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (_entry, signal) => {
        if (!sendStarted) {
          sendStarted = true;
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        return await new Promise<{ updatedAt: string }>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          duckSignal.aborted = true;
          for (const fn of Array.from(listeners)) fn();
        });
      },
    });

    await duckQueue.enqueue({ elapsedSeconds: 30, text: 'duck-abort', isBookmark: false });
    const res = await duckQueue.flush(duckSignal as unknown as AbortSignal);
    expect(res).toEqual({ flushed: 0, dropped: 1 });
    expect(listeners.size).toBe(0);
  });
});
