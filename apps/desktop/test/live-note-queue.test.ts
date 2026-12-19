// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit tests for desktop in-memory live quick-note retry queue hardening (#10080):
// callback isolation, clear() flush dropped reporting & pendingCount(), terminal 401/403/404 halt, and option bounds.
import { describe, expect, it, vi } from 'vitest';
import { createLiveNoteQueue } from '../src/capture/live-note-queue.ts';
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
