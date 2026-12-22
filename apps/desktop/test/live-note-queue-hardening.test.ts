// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11489: live-note-queue mid-flush pendingCount(), getter-safe entries/options,
// elapsedSeconds and Unicode/NFC text bounds, sanitized errorCodeOf()/extractUpdatedAt(), and cross-realm API errors.
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  LIVE_NOTE_ELAPSED_MAX,
  LIVE_NOTE_ERROR_CODE_MAX,
  LIVE_NOTE_TEXT_MAX_CODE_POINTS,
  LIVE_NOTE_UPDATED_AT_MAX,
  createLiveNoteQueue,
  isTransientLiveNoteError,
  type LiveNoteEntry,
  type LiveNoteQueueOptions,
} from '../src/capture/live-note-queue.ts';
import { DesktopApiError } from '../src/server-api.ts';

const UPDATED_AT = '2026-12-22T01:50:00.000Z';

describe('live-note-queue mid-flush pendingCount() accuracy (#11489)', () => {
  it('reports pendingCount() === 1 while the final deferred note is uploading during flush(), then 0 on settle', async () => {
    let phase: 'defer' | 'flush' = 'defer';
    let inFlightStarted = false;
    let releaseUpload!: () => void;

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        inFlightStarted = true;
        await new Promise<void>((resolve) => {
          releaseUpload = resolve;
        });
        return { updatedAt: UPDATED_AT };
      },
    });

    await queue.enqueue({ elapsedSeconds: 15, text: 'final-deferred', isBookmark: false });
    expect(queue.pendingCount()).toBe(1);

    phase = 'flush';
    const flushPromise = queue.flush();
    await vi.waitFor(() => expect(inFlightStarted).toBe(true));

    // Must remain 1 while the deferred note is still uploading (never dip to 0 prematurely).
    expect(queue.pendingCount()).toBe(1);

    releaseUpload();
    expect(await flushPromise).toEqual({ flushed: 1, dropped: 0 });
    expect(queue.pendingCount()).toBe(0);
  });

  it('tracks multi-item flush() decrementing accurately and zeroes pendingCount() immediately on clear()', async () => {
    let phase: 'defer' | 'flush' = 'defer';
    let firstInFlight = false;
    let secondInFlight = false;
    let releaseFirst!: () => void;

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry, signal) => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        if (entry.elapsedSeconds === 10) {
          firstInFlight = true;
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return { updatedAt: UPDATED_AT };
        }
        secondInFlight = true;
        return await new Promise<{ updatedAt: string }>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'n1', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'n2', isBookmark: false });
    expect(queue.pendingCount()).toBe(2);

    phase = 'flush';
    const flushPromise = queue.flush();
    await vi.waitFor(() => expect(firstInFlight).toBe(true));
    expect(queue.pendingCount()).toBe(2);

    releaseFirst();
    await vi.waitFor(() => expect(secondInFlight).toBe(true));
    expect(queue.pendingCount()).toBe(1);

    queue.clear();
    expect(queue.pendingCount()).toBe(0);
    expect(await flushPromise).toEqual({ flushed: 1, dropped: 1 });
    expect(queue.pendingCount()).toBe(0);
  });

  it('preserves pendingCount() without double-counting when flush() aborts or hits persistent transient outage', async () => {
    let phase: 'defer' | 'outage' | 'abort' = 'defer';
    let abortStarted = false;
    const abortCtrl = new AbortController();

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (_entry, signal) => {
        if (phase === 'defer' || phase === 'outage') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        abortStarted = true;
        return await new Promise<{ updatedAt: string }>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'keep-me', isBookmark: false });
    expect(queue.pendingCount()).toBe(1);

    phase = 'outage';
    expect(await queue.flush()).toEqual({ flushed: 0, dropped: 1 });
    expect(queue.pendingCount()).toBe(1);

    phase = 'abort';
    const flushPromise = queue.flush(abortCtrl.signal);
    await vi.waitFor(() => expect(abortStarted).toBe(true));
    expect(queue.pendingCount()).toBe(1);
    abortCtrl.abort();
    expect(await flushPromise).toEqual({ flushed: 0, dropped: 1 });
    expect(queue.pendingCount()).toBe(1);
  });
});

describe('live-note-queue getter-safe entry snapshotting, elapsedSeconds cap, and Unicode/NFC text bounds (#11489)', () => {
  it('never throws synchronously on throwing entry getters or Proxy traps during enqueue()', async () => {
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

    const hostileGetters = {} as LiveNoteEntry;
    Object.defineProperties(hostileGetters, {
      elapsedSeconds: {
        enumerable: true,
        get() {
          throw new Error('elapsed getter exploded');
        },
      },
      text: {
        enumerable: true,
        get() {
          throw new Error('text getter exploded');
        },
      },
      isBookmark: {
        enumerable: true,
        get() {
          throw new Error('bookmark getter exploded');
        },
      },
    });

    const hostileProxy = new Proxy({} as LiveNoteEntry, {
      get() {
        throw new Error('proxy trap exploded');
      },
    });

    const partialThrowing = { elapsedSeconds: 42, isBookmark: true } as LiveNoteEntry;
    Object.defineProperty(partialThrowing, 'text', {
      enumerable: true,
      get() {
        throw new Error('only text getter exploded');
      },
    });

    expect(await queue.enqueue(hostileGetters)).toEqual({ ok: true, elapsedSeconds: 0, saved: true, updatedAt: UPDATED_AT });
    expect(await queue.enqueue(hostileProxy)).toEqual({ ok: true, elapsedSeconds: 0, saved: true, updatedAt: UPDATED_AT });
    expect(await queue.enqueue(partialThrowing)).toEqual({ ok: true, elapsedSeconds: 42, saved: true, updatedAt: UPDATED_AT });
    expect(sent).toEqual([
      { elapsedSeconds: 0, isBookmark: false },
      { elapsedSeconds: 0, isBookmark: false },
      { elapsedSeconds: 42, isBookmark: true },
    ]);
  });

  it('caps elapsedSeconds to [0, LIVE_NOTE_ELAPSED_MAX] while keeping primitive text coercion', async () => {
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

    const r1 = await queue.enqueue({ elapsedSeconds: LIVE_NOTE_ELAPSED_MAX + 50_000, text: 'capped', isBookmark: false });
    const r2 = await queue.enqueue({ elapsedSeconds: Number.MAX_SAFE_INTEGER, text: 98765 as unknown as string, isBookmark: false });
    const r3 = await queue.enqueue({ elapsedSeconds: LIVE_NOTE_ELAPSED_MAX + 0.9, isBookmark: true });

    expect(r1).toEqual({ ok: true, elapsedSeconds: LIVE_NOTE_ELAPSED_MAX, saved: true, updatedAt: UPDATED_AT });
    expect(r2).toEqual({ ok: true, elapsedSeconds: LIVE_NOTE_ELAPSED_MAX, saved: true, updatedAt: UPDATED_AT });
    expect(r3).toEqual({ ok: true, elapsedSeconds: LIVE_NOTE_ELAPSED_MAX, saved: true, updatedAt: UPDATED_AT });
    expect(sent).toEqual([
      { elapsedSeconds: LIVE_NOTE_ELAPSED_MAX, text: 'capped', isBookmark: false },
      { elapsedSeconds: LIVE_NOTE_ELAPSED_MAX, text: '98765', isBookmark: false },
      { elapsedSeconds: LIVE_NOTE_ELAPSED_MAX, isBookmark: true },
    ]);
  });

  it('strips C0/C1 controls, BiDi overrides, invisible fillers, and lone surrogates, normalizes NFC, and clamps to 500 code points', async () => {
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

    const dirty =
      '\x00\x07\x1F\x7F\u0085\u009F' +
      '\u202A\u202E\u2066\u2069\u200E\u200F' +
      '\u200B\uFEFF\u034F\u2800\u3164' +
      '\uD800' +
      'Vie\u0323\u0302t Nam 😀' +
      '\uDC00';
    await queue.enqueue({ elapsedSeconds: 10, text: dirty, isBookmark: false });

    const overlongEmoji = '😀'.repeat(LIVE_NOTE_TEXT_MAX_CODE_POINTS + 25);
    await queue.enqueue({ elapsedSeconds: 20, text: overlongEmoji, isBookmark: false });

    const boundarySurrogate = `${'a'.repeat(LIVE_NOTE_TEXT_MAX_CODE_POINTS - 1)}😀z`;
    await queue.enqueue({ elapsedSeconds: 30, text: boundarySurrogate, isBookmark: false });

    const nfdBeforeClamp = `${'a'.repeat(LIVE_NOTE_TEXT_MAX_CODE_POINTS - 1)}e\u0302\u0323z`;
    await queue.enqueue({ elapsedSeconds: 40, text: nfdBeforeClamp, isBookmark: false });

    expect(sent[0]?.text).toBe('Việt Nam 😀');
    expect(Array.from(sent[1]?.text ?? '')).toHaveLength(LIVE_NOTE_TEXT_MAX_CODE_POINTS);
    expect(sent[1]?.text).toBe('😀'.repeat(LIVE_NOTE_TEXT_MAX_CODE_POINTS));
    expect(sent[2]?.text).toBe(`${'a'.repeat(LIVE_NOTE_TEXT_MAX_CODE_POINTS - 1)}😀`);
    expect(sent[3]?.text).toBe(`${'a'.repeat(LIVE_NOTE_TEXT_MAX_CODE_POINTS - 1)}ệ`);
  });
});

describe('live-note-queue immutable getter-safe options snapshot (#11489)', () => {
  it('snapshots options once at construction and ignores subsequent caller mutations', async () => {
    let getterReads = 0;
    const saved: string[] = [];
    const errors: Array<{ code: string; status: number | null }> = [];
    let attempt = 0;

    const mutableOptions: LiveNoteQueueOptions = {
      maxRetries: 1,
      baseBackoffMs: 1,
      send: async () => {
        attempt += 1;
        if (attempt === 1) throw new DesktopApiError('UNAVAILABLE', 503, 'Blip');
        return { updatedAt: UPDATED_AT };
      },
      sleep: async () => undefined,
      onSaved: (_entry, ts) => saved.push(ts),
      onError: (code, status) => errors.push({ code, status }),
    };

    const originalSend = mutableOptions.send;
    Object.defineProperty(mutableOptions, 'send', {
      enumerable: true,
      configurable: true,
      get() {
        getterReads += 1;
        return originalSend;
      },
    });

    const queue = createLiveNoteQueue(mutableOptions);
    expect(getterReads).toBe(1);

    // Mutate options after construction: queue must keep original snapshotted callbacks.
    Object.defineProperty(mutableOptions, 'send', {
      enumerable: true,
      configurable: true,
      value: async () => {
        throw new Error('mutated send must not run');
      },
    });
    mutableOptions.onSaved = () => {
      throw new Error('mutated onSaved must not run');
    };
    mutableOptions.sleep = async () => {
      throw new Error('mutated sleep must not run');
    };

    const res = await queue.enqueue({ elapsedSeconds: 5, text: 'snapshot-safe', isBookmark: false });
    expect(res).toEqual({ ok: true, elapsedSeconds: 5, saved: true, updatedAt: UPDATED_AT });
    expect(getterReads).toBe(1);
    expect(saved).toEqual([UPDATED_AT]);
    expect(errors).toEqual([]);
  });

  it('handles null, primitive, and throwing-getter options safely and fails closed without retrying when send is missing', async () => {
    const sleepCalls: number[] = [];
    const errors: Array<{ code: string; status: number | null }> = [];

    const nullQueue = createLiveNoteQueue(null as unknown as LiveNoteQueueOptions);
    const primQueue = createLiveNoteQueue('invalid' as unknown as LiveNoteQueueOptions);
    const proxyQueue = createLiveNoteQueue(
      new Proxy({} as LiveNoteQueueOptions, {
        get() {
          throw new Error('options proxy exploded');
        },
      }),
    );
    const badSendQueue = createLiveNoteQueue({
      send: 'not-a-function' as unknown as LiveNoteQueueOptions['send'],
      maxRetries: 3,
      baseBackoffMs: 1,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      onError: (code, status) => {
        errors.push({ code, status });
      },
    });

    expect(await nullQueue.enqueue({ elapsedSeconds: 1, text: 'a', isBookmark: false })).toEqual({
      ok: false,
      elapsedSeconds: 1,
      code: 'INVALID_CONFIG',
      transient: false,
    });
    expect(await primQueue.enqueue({ elapsedSeconds: 2, text: 'b', isBookmark: false })).toEqual({
      ok: false,
      elapsedSeconds: 2,
      code: 'INVALID_CONFIG',
      transient: false,
    });
    expect(await proxyQueue.enqueue({ elapsedSeconds: 3, text: 'c', isBookmark: false })).toEqual({
      ok: false,
      elapsedSeconds: 3,
      code: 'INVALID_CONFIG',
      transient: false,
    });
    expect(await badSendQueue.enqueue({ elapsedSeconds: 4, text: 'd', isBookmark: false })).toEqual({
      ok: false,
      elapsedSeconds: 4,
      code: 'INVALID_CONFIG',
      transient: false,
    });

    expect(sleepCalls).toEqual([]);
    expect(errors).toEqual([{ code: 'INVALID_CONFIG', status: null }]);
    expect(badSendQueue.pendingCount()).toBe(0);
    expect(await badSendQueue.flush()).toEqual({ flushed: 0, dropped: 0 });
  });

  it('falls back to defaultSleep when options.sleep is not a function instead of returning CANCELLED', async () => {
    let attempts = 0;
    const queue = createLiveNoteQueue({
      maxRetries: 1,
      baseBackoffMs: 0,
      sleep: 'not-a-fn' as unknown as NonNullable<LiveNoteQueueOptions['sleep']>,
      send: async () => {
        attempts += 1;
        if (attempts === 1) throw new DesktopApiError('UNAVAILABLE', 503, 'Temporary blip');
        return { updatedAt: UPDATED_AT };
      },
    });

    const outcome = await queue.enqueue({ elapsedSeconds: 9, text: 'fallback-sleep', isBookmark: false });
    expect(outcome).toEqual({ ok: true, elapsedSeconds: 9, saved: true, updatedAt: UPDATED_AT });
    expect(attempts).toBe(2);
  });
});

describe('live-note-queue errorCodeOf()/extractUpdatedAt() hygiene and cross-realm API errors (#11489)', () => {
  it('sanitizes and bounds error codes and updatedAt timestamps while falling back safely on empty codes', async () => {
    const errors: Array<{ code: string; status: number | null }> = [];
    const savedTimestamps: string[] = [];

    const overlongCode = `\x00\u202E${'E'.repeat(LIVE_NOTE_ERROR_CODE_MAX + 40)}\u200B\uD800`;
    const emptyDirtyCode = '\x00\u202E\u200B\uFEFF\u034F\u2800\u3164\uD800   ';
    const spacedBoundaryCode = `ERR${' '.repeat(LIVE_NOTE_ERROR_CODE_MAX)}TAIL`;
    const dirtyUpdatedAt = `\x00\u202E${UPDATED_AT}\r\n\u200B\uFEFF\uDC00`;
    const overlongUpdatedAt = `2026-12-22T01:50:00.000Z-${'😀'.repeat(LIVE_NOTE_UPDATED_AT_MAX)}`;

    let step = 0;
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        step += 1;
        if (step === 1) throw new DesktopApiError(overlongCode, 422, 'Overlong code');
        if (step === 2) throw new DesktopApiError(emptyDirtyCode, 422, 'Empty after strip');
        if (step === 3) throw new DesktopApiError(spacedBoundaryCode, 422, 'Trailing space boundary');
        if (step === 4) return { updatedAt: dirtyUpdatedAt };
        return { updatedAt: overlongUpdatedAt };
      },
      onError: (code, status) => errors.push({ code, status }),
      onSaved: (_entry, updatedAt) => savedTimestamps.push(updatedAt),
    });

    const r1 = await queue.enqueue({ elapsedSeconds: 1, text: 'c1', isBookmark: false });
    const r2 = await queue.enqueue({ elapsedSeconds: 2, text: 'c2', isBookmark: false });
    const r3 = await queue.enqueue({ elapsedSeconds: 3, text: 'c3', isBookmark: false });
    const r4 = await queue.enqueue({ elapsedSeconds: 4, text: 'c4', isBookmark: false });
    const r5 = await queue.enqueue({ elapsedSeconds: 5, text: 'c5', isBookmark: false });

    expect(r1).toEqual({
      ok: false,
      elapsedSeconds: 1,
      code: 'E'.repeat(LIVE_NOTE_ERROR_CODE_MAX),
      transient: false,
    });
    expect(r2).toEqual({
      ok: false,
      elapsedSeconds: 2,
      code: 'HTTP_ERROR',
      transient: false,
    });
    expect(r3).toEqual({
      ok: false,
      elapsedSeconds: 3,
      code: 'ERR',
      transient: false,
    });
    expect(r4).toEqual({ ok: true, elapsedSeconds: 4, saved: true, updatedAt: UPDATED_AT });
    expect(r5.ok).toBe(true);
    if (r5.ok) {
      expect(Array.from(r5.updatedAt)).toHaveLength(LIVE_NOTE_UPDATED_AT_MAX);
      expect(r5.updatedAt.startsWith('2026-12-22T01:50:00.000Z-')).toBe(true);
    }
    expect(errors).toEqual([
      { code: 'E'.repeat(LIVE_NOTE_ERROR_CODE_MAX), status: 422 },
      { code: 'HTTP_ERROR', status: 422 },
      { code: 'ERR', status: 422 },
    ]);
    expect(savedTimestamps[0]).toBe(UPDATED_AT);
    expect(Array.from(savedTimestamps[1] ?? '')).toHaveLength(LIVE_NOTE_UPDATED_AT_MAX);
  });

  it('classifies cross-realm DesktopApiError-shaped 4xx errors as non-transient and halts on 401/403/404 while keeping TypeError transient', async () => {
    const crossRealm422 = runInNewContext(
      "Object.assign(new Error('Too long'), { name: 'DesktopApiError', code: 'NOTES_TOO_LONG', status: 422 })",
    ) as unknown;
    const crossRealm401 = runInNewContext(
      "Object.assign(new Error('Expired'), { name: 'DesktopApiError', code: 'UNAUTHORIZED', status: 401 })",
    ) as unknown;
    const crossRealm503 = runInNewContext(
      "Object.assign(new Error('Busy'), { name: 'DesktopApiError', code: 'UNAVAILABLE', status: 503 })",
    ) as unknown;
    const crossRealmTypeError = runInNewContext("new TypeError('network down')") as unknown;
    const hostileErrorProxy = new Proxy(
      {},
      {
        get() {
          throw new Error('error proxy exploded');
        },
        getPrototypeOf() {
          throw new Error('prototype trap exploded');
        },
      },
    );

    expect(crossRealm422 instanceof DesktopApiError).toBe(false);
    expect(isTransientLiveNoteError(crossRealm422)).toBe(false);
    expect(isTransientLiveNoteError(crossRealm401)).toBe(false);
    expect(isTransientLiveNoteError(crossRealm503)).toBe(true);
    expect(isTransientLiveNoteError(new TypeError('network down'))).toBe(true);
    expect(isTransientLiveNoteError(crossRealmTypeError)).toBe(true);
    expect(isTransientLiveNoteError(hostileErrorProxy)).toBe(true);

    // Single-read consistency: stateful getter mutating status after first read still yields consistent halt/error.
    let statusReads = 0;
    const stateful401 = {
      name: 'DesktopApiError',
      code: 'UNAUTHORIZED',
      get status(): number {
        statusReads += 1;
        return statusReads === 1 ? 401 : 503;
      },
    };
    const statefulErrors: Array<{ code: string; status: number | null }> = [];
    const qStateful = createLiveNoteQueue({
      maxRetries: 2,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        throw stateful401;
      },
      onError: (code, status) => statefulErrors.push({ code, status }),
    });
    expect(await qStateful.enqueue({ elapsedSeconds: 5, text: 'stateful', isBookmark: false })).toEqual({
      ok: false,
      elapsedSeconds: 5,
      code: 'UNAUTHORIZED',
      transient: false,
    });
    expect(statusReads).toBe(1);
    expect(statefulErrors).toEqual([{ code: 'UNAUTHORIZED', status: 401 }]);

    // Hostile Proxy with throwing getPrototypeOf trap fails as transient network error cleanly without escaping catch.
    const qHostileProxy = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        throw hostileErrorProxy;
      },
    });
    expect(await qHostileProxy.enqueue({ elapsedSeconds: 6, text: 'proxy-err', isBookmark: false })).toEqual({
      ok: false,
      elapsedSeconds: 6,
      code: 'NETWORK_ERROR',
      transient: true,
    });
    expect(qHostileProxy.pendingCount()).toBe(1);

    let calls422 = 0;
    const q422 = createLiveNoteQueue({
      maxRetries: 3,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        calls422 += 1;
        throw crossRealm422;
      },
    });
    expect(await q422.enqueue({ elapsedSeconds: 10, text: 'x', isBookmark: false })).toEqual({
      ok: false,
      elapsedSeconds: 10,
      code: 'NOTES_TOO_LONG',
      transient: false,
    });
    expect(calls422).toBe(1);
    expect(q422.pendingCount()).toBe(0);

    let calls401 = 0;
    const q401 = createLiveNoteQueue({
      maxRetries: 3,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async () => {
        calls401 += 1;
        throw crossRealm401;
      },
    });
    expect(await q401.enqueue({ elapsedSeconds: 20, text: 'y', isBookmark: false })).toEqual({
      ok: false,
      elapsedSeconds: 20,
      code: 'UNAUTHORIZED',
      transient: false,
    });
    // Terminal 401 halt latches across realms so subsequent enqueue never hits send.
    expect(await q401.enqueue({ elapsedSeconds: 30, text: 'z', isBookmark: false })).toEqual({
      ok: false,
      elapsedSeconds: 30,
      code: 'UNAUTHORIZED',
      transient: false,
    });
    expect(calls401).toBe(1);
  });
});
