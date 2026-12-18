// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #9954: offscreen and background capture lifecycle races
// (onLost/ticker/dedupe during stop, overlapping capture-start, pause/resume vs stop,
// async tick TOCTOU, start storage rollback and best-effort badge, and markLost badge preservation).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOST_KEY, pendingScopeKey, RECORDING_KEY, type RecordingState } from '../src/messages.ts';
import { VIETNAMESE } from '../src/strings.ts';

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

const MEETING_ID = '99540000-0000-4000-8000-000000000001';
const MEETING_ID_2 = '99540000-0000-4000-8000-000000000002';

const baseCaptureStart = (streamId = 'stream-1') => ({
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
  streamId,
});

const baseStartRequest = (streamId = 'stream-1') => ({
  type: 'start' as const,
  title: 'Weekly Sync',
  consentMethod: 'told_at_start',
  consentAgreed: true,
  keepVideo: false,
  liveNotes: false,
  streamId,
});

function baseAccountState() {
  return {
    appAddress: 'https://app.ludy.vn',
    apiAddress: 'https://api.ludy.vn',
    activeOrg: 'org-1',
    accounts: {
      'org-1': {
        orgId: 'org-1',
        orgSlug: 'dos',
        token: 'crx_test',
        tokenId: 'tok-1',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    enabled: { meetings: true },
  };
}

function baseRecordingState(meetingId = MEETING_ID): RecordingState {
  return {
    meetingId,
    title: 'Weekly Sync',
    startedAt: 1_700_000_000_000,
    keepVideo: false,
    micMissing: false,
    orgId: 'org-1',
    address: 'https://api.ludy.vn',
    tokenId: 'tok-1',
  };
}

describe('offscreen capture lifecycle races (#9954)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../src/capture-run.ts');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('detaches current and ticker before awaiting stop(), suppresses onLost during upload, joins duplicate stops, and guards concurrent messages', async () => {
    vi.resetModules();
    vi.useFakeTimers();

    const lostHolder: { cb: ((reason: 'tab_closed' | 'unknown' | 'storage_full') => void) | null } = { cb: null };
    let startCalls = 0;
    let stopCalls = 0;
    const stopDeferred = createDeferred<{ uploaded: boolean; meetingId: string }>();
    const sentMessages: unknown[] = [];
    const listeners: RuntimeListener[] = [];

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => {
        startCalls += 1;
        const id = startCalls === 1 ? MEETING_ID : MEETING_ID_2;
        return {
          ok: true,
          running: {
            meetingId: id,
            startedAt: 1_700_000_000_000,
            micMissing: false,
            isPaused: () => false,
            elapsedMs: () => 5_000,
            pause: async () => ({ paused: true, elapsedMs: 5_000 }),
            resume: async () => ({ paused: false, elapsedMs: 5_000, resumedAt: 1_700_000_005_000 }),
            onLost: (cb: (reason: 'tab_closed' | 'unknown' | 'storage_full') => void) => {
              lostHolder.cb = cb;
            },
            stop: async () => {
              stopCalls += 1;
              if (startCalls === 1) return stopDeferred.promise;
              return { uploaded: true, meetingId: id };
            },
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
    expect(listeners).toHaveLength(1);

    const sendOffscreen = (msg: unknown) =>
      new Promise<unknown>((resolve) => {
        let resolved = false;
        const respond = (reply: unknown) => {
          resolved = true;
          resolve(reply);
        };
        const handled = listeners[0]!(msg, { id: 'ext-offscreen' }, respond);
        if (!handled && !resolved) resolve(undefined);
      });

    const started = await sendOffscreen(baseCaptureStart());
    expect(started).toMatchObject({ ok: true, meetingId: MEETING_ID });

    await vi.advanceTimersByTimeAsync(1_100);
    expect(sentMessages).toEqual([{ type: 'tick', elapsedMs: 5_000 }]);

    // Begin slow capture-stop; ticker and current detach before running.stop() settles.
    const stop1Promise = sendOffscreen({ target: 'offscreen', type: 'capture-stop' });
    await flushMicrotasks();
    expect(stopCalls).toBe(1);

    // No 1s ticks emitted while uploading.
    await vi.advanceTimersByTimeAsync(3_100);
    expect(sentMessages).toHaveLength(1);

    // onLost firing during slow upload must neither double-stop nor emit false lost.
    lostHolder.cb?.('tab_closed');
    await flushMicrotasks();
    expect(stopCalls).toBe(1);
    expect(sentMessages.filter((m) => (m as { type?: string }).type === 'lost')).toEqual([]);

    // Duplicate capture-stop joins in-flight stop without calling running.stop() again.
    const stop2Promise = sendOffscreen({ target: 'offscreen', type: 'capture-stop' });
    await flushMicrotasks();
    expect(stopCalls).toBe(1);

    // capture-start returns busy while stopping; capture-pause/resume return idle; status stays active.
    expect(await sendOffscreen(baseCaptureStart('stream-2'))).toEqual({ ok: false, reason: 'busy' });
    expect(startCalls).toBe(1);
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-pause' })).toEqual({ ok: false, reason: 'idle' });
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-resume' })).toEqual({ ok: false, reason: 'idle' });
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-status' })).toEqual({ active: true });

    // Resolve slow upload -> both stop callers get the same reply, then offscreen accepts a new start.
    stopDeferred.resolve({ uploaded: true, meetingId: MEETING_ID });
    expect(await stop1Promise).toEqual({ ok: true, uploaded: true, meetingId: MEETING_ID });
    expect(await stop2Promise).toEqual({ ok: true, uploaded: true, meetingId: MEETING_ID });
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-status' })).toEqual({ active: false });

    const restarted = await sendOffscreen(baseCaptureStart('stream-3'));
    expect(restarted).toMatchObject({ ok: true, meetingId: MEETING_ID_2 });
    expect(startCalls).toBe(2);
  });

  it('cleans up stopping and ticker in finally when running.stop() rejects without wedging offscreen in busy', async () => {
    vi.resetModules();
    vi.useFakeTimers();

    let startCalls = 0;
    let firstStopCalls = 0;
    const sentMessages: unknown[] = [];
    const listeners: RuntimeListener[] = [];

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => {
        startCalls += 1;
        const id = startCalls === 1 ? MEETING_ID : MEETING_ID_2;
        return {
          ok: true,
          running: {
            meetingId: id,
            startedAt: 1_700_000_000_000,
            micMissing: false,
            elapsedMs: () => 4_000,
            onLost: () => undefined,
            stop: async () => {
              if (id === MEETING_ID) {
                firstStopCalls += 1;
                throw new Error('stop failed');
              }
              return { uploaded: true, meetingId: id };
            },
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
    const sendOffscreen = (msg: unknown) =>
      new Promise<unknown>((resolve) => {
        const handled = listeners[0]!(msg, { id: 'ext-offscreen' }, resolve);
        expect(handled).toBe(true);
      });

    expect(await sendOffscreen(baseCaptureStart())).toMatchObject({ ok: true, meetingId: MEETING_ID });
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-stop' })).toEqual({ ok: false, reason: 'error' });
    expect(firstStopCalls).toBe(1);

    // While retained in failedStop awaiting a retry, capture-status stays active and pause/resume report error (not idle)
    // so the background worker never destroys un-uploaded audio via closeOffscreen().
    let statusAfterFail: unknown;
    listeners[0]!({ target: 'offscreen', type: 'capture-status' }, { id: 'ext-offscreen' }, (r) => {
      statusAfterFail = r;
    });
    expect(statusAfterFail).toEqual({ active: true, meetingId: MEETING_ID, paused: false });
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-pause' })).toEqual({ ok: false, reason: 'error' });
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-resume' })).toEqual({ ok: false, reason: 'error' });

    // Ticker must not leak after a rejected stop().
    await vi.advanceTimersByTimeAsync(3_100);
    expect(sentMessages).toEqual([]);

    // Offscreen must not be wedged in busy after a rejected stop() and attempts best-effort cleanup of stale failed capture.
    expect(await sendOffscreen(baseCaptureStart('stream-2'))).toMatchObject({ ok: true, meetingId: MEETING_ID_2 });
    expect(firstStopCalls).toBe(2);
    expect(startCalls).toBe(2);
  });

  it('still delivers onLost for a capture whose previous capture-stop rejected', async () => {
    vi.resetModules();
    const lostHolder: { cb: ((reason: 'tab_closed' | 'unknown' | 'storage_full') => void) | null } = { cb: null };
    let stopCalls = 0;
    const sentMessages: unknown[] = [];
    const listeners: RuntimeListener[] = [];

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => ({
        ok: true,
        running: {
          meetingId: MEETING_ID,
          startedAt: 1_700_000_000_000,
          micMissing: false,
          elapsedMs: () => 4_000,
          onLost: (cb: (reason: 'tab_closed' | 'unknown' | 'storage_full') => void) => {
            lostHolder.cb = cb;
          },
          stop: async () => {
            stopCalls += 1;
            if (stopCalls === 1) throw new Error('pre-stop markStopped failed');
            return { uploaded: true, meetingId: MEETING_ID };
          },
        },
      }),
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
    const sendOffscreen = (msg: unknown) =>
      new Promise<unknown>((resolve) => {
        const handled = listeners[0]!(msg, { id: 'ext-offscreen' }, resolve);
        expect(handled).toBe(true);
      });

    expect(await sendOffscreen(baseCaptureStart())).toMatchObject({ ok: true, meetingId: MEETING_ID });
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-stop' })).toEqual({ ok: false, reason: 'error' });

    lostHolder.cb?.('tab_closed');
    await settle();
    expect(stopCalls).toBe(2);
    expect(sentMessages).toContainEqual({
      type: 'lost',
      reason: 'tab_closed',
      meetingId: MEETING_ID,
      title: 'Weekly Sync',
      uploaded: true,
    });
  });

  it('guards overlapping capture-start calls with an in-flight starting lock and resets on rejection', async () => {
    vi.resetModules();
    vi.useFakeTimers();

    let startCalls = 0;
    const firstStartDeferred = createDeferred<{
      ok: true;
      running: {
        meetingId: string;
        startedAt: number;
        micMissing: boolean;
        elapsedMs: () => number;
        onLost: () => void;
        stop: () => Promise<{ uploaded: boolean; meetingId: string }>;
      };
    }>();
    const sentMessages: unknown[] = [];
    const listeners: RuntimeListener[] = [];

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => {
        startCalls += 1;
        if (startCalls === 1) return firstStartDeferred.promise;
        return {
          ok: true,
          running: {
            meetingId: MEETING_ID_2,
            startedAt: 1_700_000_001_000,
            micMissing: false,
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
    const sendOffscreen = (msg: unknown) =>
      new Promise<unknown>((resolve) => {
        const handled = listeners[0]!(msg, { id: 'ext-offscreen' }, resolve);
        expect(handled).toBe(true);
      });

    const p1 = sendOffscreen(baseCaptureStart('stream-a'));
    const p2 = sendOffscreen(baseCaptureStart('stream-b'));

    // Overlapping start immediately returns busy without calling startCapture a second time.
    expect(await p2).toEqual({ ok: false, reason: 'busy' });
    expect(startCalls).toBe(1);

    // If first start rejects, starting guard clears in finally so subsequent start succeeds.
    firstStartDeferred.reject(new Error('transient getUserMedia failure'));
    expect(await p1).toEqual({ ok: false, reason: 'setup' });

    const p3 = await sendOffscreen(baseCaptureStart('stream-c'));
    expect(p3).toMatchObject({ ok: true, meetingId: MEETING_ID_2 });
    expect(startCalls).toBe(2);

    // Exactly one interval ticks once per second (no leaked intervals).
    await vi.advanceTimersByTimeAsync(1_100);
    expect(sentMessages).toEqual([{ type: 'tick', elapsedMs: 2_000 }]);
  });

  it('sends capture-start reply before emitting lost when running.onLost fires synchronously during start (#9996)', async () => {
    vi.resetModules();
    const events: string[] = [];
    const listeners: RuntimeListener[] = [];

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => ({
        ok: true,
        running: {
          meetingId: MEETING_ID,
          startedAt: 1_700_000_000_000,
          micMissing: false,
          elapsedMs: () => 0,
          onLost: (cb: (reason: 'tab_closed' | 'unknown' | 'storage_full') => void) => {
            cb('tab_closed');
          },
          stop: async () => ({ uploaded: false, meetingId: MEETING_ID }),
        },
      }),
    }));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-offscreen',
        sendMessage: async (msg: { type?: string }) => {
          if (msg.type === 'lost') events.push('lost-sent');
          return undefined;
        },
        onMessage: {
          addListener: (fn: RuntimeListener) => listeners.push(fn),
        },
      },
    });

    await import('../src/offscreen.ts');
    const reply = await new Promise<unknown>((resolve) => {
      const handled = listeners[0]!(baseCaptureStart('stream-sync-lost'), { id: 'ext-offscreen' }, (res) => {
        events.push('start-replied');
        resolve(res);
      });
      expect(handled).toBe(true);
    });
    expect(reply).toMatchObject({ ok: true, meetingId: MEETING_ID });
    await settle();
    expect(events).toEqual(['start-replied', 'lost-sent']);
  });
});

describe('background worker lifecycle races (#9954)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function bootBackground(opts: {
    storage?: Record<string, unknown>;
    contexts?: Array<Record<string, unknown>>;
    sendMessage?: (msg: { target?: string; type?: string }) => Promise<unknown>;
    onStorageGet?: (keys: string | string[], fallback: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>;
    onStorageSet?: (items: Record<string, unknown>, fallback: () => Promise<void>) => Promise<void>;
    onStorageRemove?: (key: string, fallback: () => Promise<void>) => Promise<void>;
    failSetBadgeText?: boolean;
    fetchMock?: (url: string) => Promise<Response>;
    withLiveTabs?: boolean;
  }) {
    vi.resetModules();
    const storageData: Record<string, unknown> = {
      'ludy-extension-state': baseAccountState(),
      ...opts.storage,
    };
    const listeners: RuntimeListener[] = [];
    const storageChangedListeners: Array<(changes: Record<string, unknown>, areaName: string) => void> = [];
    const sentMessages: Array<{ target?: string; type?: string }> = [];
    const badgeState = {
      text: '',
      color: '',
      title: 'Ludy',
      textHistory: [] as string[],
    };
    let closeDocumentCalls = 0;

    vi.stubGlobal('navigator', { language: 'vi-VN' });
    if (opts.fetchMock) {
      vi.stubGlobal('fetch', opts.fetchMock);
    }

    const defaultGet = async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
    };
    const defaultSet = async (items: Record<string, unknown>) => {
      Object.assign(storageData, items);
      const changes = Object.fromEntries(Object.keys(items).map((k) => [k, { newValue: items[k] }]));
      for (const fn of storageChangedListeners) fn(changes, 'local');
    };
    const defaultRemove = async (key: string) => {
      delete storageData[key];
      for (const fn of storageChangedListeners) fn({ [key]: {} }, 'local');
    };

    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      permissions: { contains: async () => true },
      offscreen: {
        createDocument: async () => undefined,
        closeDocument: async () => {
          closeDocumentCalls += 1;
        },
      },
      storage: {
        local: {
          setAccessLevel: async () => undefined,
          get: async (keys: string | string[]) =>
            opts.onStorageGet ? opts.onStorageGet(keys, () => defaultGet(keys)) : defaultGet(keys),
          set: async (items: Record<string, unknown>) =>
            opts.onStorageSet ? opts.onStorageSet(items, () => defaultSet(items)) : defaultSet(items),
          remove: async (key: string) =>
            opts.onStorageRemove ? opts.onStorageRemove(key, () => defaultRemove(key)) : defaultRemove(key),
        },
        session: {
          remove: async () => undefined,
        },
        onChanged: {
          addListener: (fn: (changes: Record<string, unknown>, areaName: string) => void) => storageChangedListeners.push(fn),
        },
      },
      ...(opts.withLiveTabs
        ? {
            tabs: {
              query: async () => [{ id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true }],
            },
          }
        : {}),
      action: {
        setBadgeText: async (details: { text: string }) => {
          if (opts.failSetBadgeText) throw new Error('action setBadgeText transient failure');
          badgeState.text = details.text;
          badgeState.textHistory.push(details.text);
        },
        setBadgeBackgroundColor: async (details: { color: string }) => {
          badgeState.color = details.color;
        },
        setTitle: async (details: { title: string }) => {
          badgeState.title = details.title;
        },
      },
      runtime: {
        id: 'ext-bg',
        getContexts: async () => opts.contexts ?? [{ contextType: 'OFFSCREEN_DOCUMENT' }],
        sendMessage: async (msg: { target?: string; type?: string }) => {
          sentMessages.push(msg);
          if (opts.sendMessage) return opts.sendMessage(msg);
          return { ok: false, reason: 'idle' };
        },
        onMessage: {
          addListener: (fn: RuntimeListener) => listeners.push(fn),
        },
      },
    });

    await import('../src/background.ts');
    expect(listeners).toHaveLength(1);

    const sendAsync = (msg: unknown) =>
      new Promise<unknown>((resolve) => {
        const handled = listeners[0]!(msg, { id: 'ext-bg' }, resolve);
        expect(handled).toBe(true);
      });
    const sendFireAndForget = (msg: unknown) => {
      listeners[0]!(msg, { id: 'ext-bg' }, () => undefined);
    };

    return {
      storageData,
      sentMessages,
      badgeState,
      getCloseDocumentCalls: () => closeDocumentCalls,
      sendAsync,
      sendFireAndForget,
    };
  }

  it('prevents rapid Pause/Resume + Stop from resurrecting RECORDING_KEY or ||/REC badge after runStop clears them', async () => {
    const pauseSent = createDeferred<void>();
    const pauseReplyDeferred = createDeferred<{ ok: true; paused: boolean; elapsedMs: number }>();

    const bg = await bootBackground({
      storage: { [RECORDING_KEY]: baseRecordingState() },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') {
          pauseSent.resolve();
          return pauseReplyDeferred.promise;
        }
        if (msg.type === 'capture-stop') return { ok: true, uploaded: true, meetingId: MEETING_ID };
        return { ok: false, reason: 'idle' };
      },
    });

    const pausePromise = bg.sendAsync({ type: 'pause' });
    const resumePromise = bg.sendAsync({ type: 'resume' });
    await pauseSent.promise;

    // Stop completes before the in-flight pause reply arrives.
    const stopReply = await bg.sendAsync({ type: 'stop' });
    expect(stopReply).toEqual({ ok: true, uploaded: true, meetingId: MEETING_ID });
    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bg.badgeState.text).toBe('');

    // Late pause reply settles after stopInFlight is already null.
    pauseReplyDeferred.resolve({ ok: true, paused: true, elapsedMs: 12_000 });
    expect(await pausePromise).toEqual({ ok: false, reason: 'idle' });
    expect(await resumePromise).toEqual({ ok: false, reason: 'idle' });

    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bg.badgeState.text).toBe('');
    expect(bg.badgeState.textHistory).not.toContain('||');
    expect(bg.badgeState.textHistory).not.toContain('REC');
  });

  it('cleans up ghost RECORDING_KEY if pause storage.set lands during closed-offscreen stop and records stopped ID', async () => {
    const pauseSetEntered = createDeferred<void>();
    const pauseSetDeferred = createDeferred<void>();
    let interceptedPauseSet = false;

    const bg = await bootBackground({
      storage: { [RECORDING_KEY]: baseRecordingState() },
      contexts: [],
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') return { ok: true, paused: true, elapsedMs: 9_000 };
        if (msg.type === 'capture-stop') throw new Error('Receiving end does not exist');
        return { ok: false, reason: 'idle' };
      },
      onStorageSet: async (items, fallback) => {
        if (RECORDING_KEY in items && !interceptedPauseSet) {
          interceptedPauseSet = true;
          pauseSetEntered.resolve();
          await pauseSetDeferred.promise;
        }
        await fallback();
      },
    });

    const pausePromise = bg.sendAsync({ type: 'pause' });
    await pauseSetEntered.promise;
    expect(interceptedPauseSet).toBe(true);

    // Closed-offscreen stop cleans up RECORDING_KEY and records stoppedRecordingIds while pause is mid-storage.set.
    const stopReply = await bg.sendAsync({ type: 'stop' });
    expect(stopReply).toEqual({ ok: false, reason: 'idle' });
    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();

    // Let pause's storage.set resolve now -> must clean up ghost RECORDING_KEY and never set '||' badge.
    pauseSetDeferred.resolve();
    expect(await pausePromise).toEqual({ ok: false, reason: 'idle' });
    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bg.badgeState.text).toBe('');
    expect(bg.badgeState.textHistory).not.toContain('||');

    // Even if a stale RECORDING_KEY were read for that closed-offscreen meeting, tick must stay suppressed.
    bg.storageData[RECORDING_KEY] = baseRecordingState();
    bg.sendFireAndForget({ type: 'tick', elapsedMs: 20_000 });
    await settle();
    expect(bg.badgeState.text).toBe('');
  });

  it('guards async tick handler against stopInFlight, stoppedRecordingIds, badgeGeneration changes, and storage rejections', async () => {
    const tickGetEntered = createDeferred<void>();
    const tickGetDeferred = createDeferred<Record<string, unknown>>();
    let deferNextRecordingGet = true;
    let rejectNextRecordingGet = false;

    const bg = await bootBackground({
      storage: { [RECORDING_KEY]: baseRecordingState() },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') return { ok: true, uploaded: true, meetingId: MEETING_ID };
        return { ok: false, reason: 'idle' };
      },
      onStorageGet: async (keys, fallback) => {
        if (keys === RECORDING_KEY && rejectNextRecordingGet) {
          rejectNextRecordingGet = false;
          throw new Error('storage read failed');
        }
        if (keys === RECORDING_KEY && deferNextRecordingGet) {
          deferNextRecordingGet = false;
          tickGetEntered.resolve();
          return tickGetDeferred.promise;
        }
        return fallback();
      },
    });

    // Tick starts async storage.get(RECORDING_KEY).
    bg.sendFireAndForget({ type: 'tick', elapsedMs: 15_000 });
    await tickGetEntered.promise;

    // Stop finishes and clears badge to ''.
    const stopReply = await bg.sendAsync({ type: 'stop' });
    expect(stopReply).toEqual({ ok: true, uploaded: true, meetingId: MEETING_ID });
    expect(bg.badgeState.text).toBe('');

    // Stale tick's storage.get now resolves with the pre-stop RecordingState -> must NOT resurrect red REC badge.
    tickGetDeferred.resolve({ [RECORDING_KEY]: baseRecordingState() });
    await settle();
    expect(bg.badgeState.text).toBe('');
    expect(bg.badgeState.textHistory).not.toContain('REC');

    // Storage rejection inside tick handler is absorbed cleanly without throwing.
    rejectNextRecordingGet = true;
    bg.sendFireAndForget({ type: 'tick', elapsedMs: 16_000 });
    await settle();
    expect(bg.badgeState.text).toBe('');
  });

  it('rolls back offscreen capture when start() storage remove or set fails, and keeps start successful if setBadge throws', async () => {
    const fetchOk = async (url: string) => {
      if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
      if (url.endsWith('/api/extension/me')) {
        return new Response(
          JSON.stringify({
            tokenId: 'tok-1',
            orgId: 'org-1',
            scopes: ['meetings'],
            expiresAt: '2027-01-01T00:00:00Z',
            features: { meetings: true },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    };

    // Case 1: storage.local.remove(LOST_KEY) fails before capture-start -> close offscreen + preserve '!' badge without starting capture.
    const bgRemoveFail = await bootBackground({
      storage: {
        [LOST_KEY]: {
          meetingId: 'old-lost-id',
          title: 'Previous Call',
          reason: 'tab_closed',
          at: 1_700_000_000_000,
          uploaded: true,
        },
      },
      contexts: [],
      fetchMock: fetchOk,
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          return { ok: true, meetingId: MEETING_ID, startedAt: 1_700_000_000_000, micMissing: false };
        }
        if (msg.type === 'capture-stop') {
          return { ok: true, uploaded: false, meetingId: MEETING_ID };
        }
        return { ok: false, reason: 'idle' };
      },
      onStorageRemove: async (key, fallback) => {
        if (key === LOST_KEY) throw new Error('storage remove failed');
        await fallback();
      },
    });

    const removeFailReply = await bgRemoveFail.sendAsync(baseStartRequest('stream-rm-fail'));
    expect(removeFailReply).toEqual({ ok: false, reason: 'setup' });
    expect(bgRemoveFail.sentMessages).toEqual([]);
    expect(bgRemoveFail.getCloseDocumentCalls()).toBe(1);
    expect(bgRemoveFail.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bgRemoveFail.badgeState.text).toBe('!');
    expect(bgRemoveFail.badgeState.color).toBe('#b54708');
    expect(bgRemoveFail.badgeState.title).toBe(VIETNAMESE.lostTitle);

    // Case 2: storage.local.set fails after capture-start succeeds -> rollback stop + close offscreen.
    const bgSetFail = await bootBackground({
      contexts: [],
      fetchMock: fetchOk,
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          return { ok: true, meetingId: MEETING_ID, startedAt: 1_700_000_000_000, micMissing: false };
        }
        if (msg.type === 'capture-stop') {
          return { ok: true, uploaded: false, meetingId: MEETING_ID };
        }
        return { ok: false, reason: 'idle' };
      },
      onStorageSet: async (items, fallback) => {
        if (RECORDING_KEY in items) throw new Error('QuotaExceededError');
        await fallback();
      },
    });

    const setFailReply = await bgSetFail.sendAsync(baseStartRequest('stream-set-fail'));
    expect(setFailReply).toEqual({ ok: false, reason: 'setup' });
    expect(bgSetFail.sentMessages).toContainEqual({ target: 'offscreen', type: 'capture-stop' });
    expect(bgSetFail.getCloseDocumentCalls()).toBe(1);
    expect(bgSetFail.storageData[RECORDING_KEY]).toBeUndefined();

    // Case 3: setBadge(recording) throws after storage succeeded -> start() still returns ok: true without rollback.
    const bgBadgeFail = await bootBackground({
      contexts: [],
      fetchMock: fetchOk,
      failSetBadgeText: true,
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          return { ok: true, meetingId: MEETING_ID, startedAt: 1_700_000_000_000, micMissing: false };
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const badgeFailReply = await bgBadgeFail.sendAsync(baseStartRequest('stream-badge-fail'));
    expect(badgeFailReply).toEqual({ ok: true, meetingId: MEETING_ID, startedAt: 1_700_000_000_000, micMissing: false });
    expect(bgBadgeFail.storageData[RECORDING_KEY]).toMatchObject({ meetingId: MEETING_ID });
    expect(bgBadgeFail.storageData[pendingScopeKey(MEETING_ID)]).toMatchObject({ orgId: 'org-1', tokenId: 'tok-1' });
    expect(bgBadgeFail.sentMessages.filter((m) => m.type === 'capture-stop')).toEqual([]);
    expect(bgBadgeFail.getCloseDocumentCalls()).toBe(0);
  });

  it('records stoppedRecordingIds in markLost and preserves amber ! badge across setBadge(null) even with live tab refresh listeners', async () => {
    const bg = await bootBackground({
      storage: { [RECORDING_KEY]: baseRecordingState() },
      withLiveTabs: true,
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') return { ok: false, reason: 'idle' };
        if (msg.type === 'capture-pause') return { ok: true, paused: true, elapsedMs: 10_000 };
        return { ok: false, reason: 'idle' };
      },
    });

    // Recording is lost -> markLost persists LOST_KEY, removes RECORDING_KEY, records stopped ID, and sets amber '!'.
    bg.sendFireAndForget({
      type: 'lost',
      reason: 'tab_closed',
      meetingId: MEETING_ID,
      title: 'Weekly Sync',
      uploaded: true,
    });
    await vi.waitFor(() => {
      expect(bg.badgeState.text).toBe('!');
      expect(bg.badgeState.title).toBe(VIETNAMESE.lostTitle);
    });

    expect(bg.storageData[LOST_KEY]).toMatchObject({ meetingId: MEETING_ID, reason: 'tab_closed', uploaded: true });
    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bg.badgeState.text).toBe('!');
    expect(bg.badgeState.color).toBe('#b54708');
    expect(bg.badgeState.title).toBe(VIETNAMESE.lostTitle);

    // A concurrent/late stop calling removeRecordingKeyWithRetry + setBadge(null) with storage.onChanged/live tabs wired
    // must preserve amber '!' instead of aborting or wiping it blank.
    bg.storageData[RECORDING_KEY] = baseRecordingState();
    const stopAfterLost = await bg.sendAsync({ type: 'stop' });
    await settle();
    expect(stopAfterLost).toEqual({ ok: false, reason: 'idle' });
    expect(bg.badgeState.text).toBe('!');
    expect(bg.badgeState.color).toBe('#b54708');
    expect(bg.badgeState.title).toBe(VIETNAMESE.lostTitle);
    expect(bg.badgeState.textHistory).not.toContain('');

    // Late tick or pause for the lost recording (even if a stale RECORDING_KEY existed) cannot resurrect REC or || badge.
    bg.storageData[RECORDING_KEY] = baseRecordingState();
    bg.sendFireAndForget({ type: 'tick', elapsedMs: 25_000 });
    await settle();
    expect(bg.badgeState.text).toBe('!');

    const latePause = await bg.sendAsync({ type: 'pause' });
    expect(latePause).toEqual({ ok: false, reason: 'idle' });
    expect(bg.badgeState.text).toBe('!');
  });

  it('does not close offscreen or clear RECORDING_KEY when pause replies error/idle while capture-status is still active (failed stop or onLost upload)', async () => {
    const bgIdleActive = await bootBackground({
      storage: { [RECORDING_KEY]: baseRecordingState() },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') return { ok: false, reason: 'idle' };
        if (msg.type === 'capture-status') return { active: true };
        return { ok: false, reason: 'idle' };
      },
    });

    const idlePauseReply = await bgIdleActive.sendAsync({ type: 'pause' });
    expect(idlePauseReply).toEqual({ ok: false, reason: 'idle' });
    expect(bgIdleActive.getCloseDocumentCalls()).toBe(0);
    expect(bgIdleActive.storageData[RECORDING_KEY]).toMatchObject({ meetingId: MEETING_ID });

    const bgErrorActive = await bootBackground({
      storage: { [RECORDING_KEY]: baseRecordingState() },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') return { ok: false, reason: 'error' };
        if (msg.type === 'capture-pause') return { ok: false, reason: 'error' };
        if (msg.type === 'capture-status') return { active: true, meetingId: MEETING_ID, paused: false };
        return { ok: false, reason: 'idle' };
      },
    });

    expect(await bgErrorActive.sendAsync({ type: 'stop' })).toEqual({ ok: false, reason: 'error' });
    expect(await bgErrorActive.sendAsync({ type: 'pause' })).toEqual({ ok: false, reason: 'error' });
    expect(bgErrorActive.getCloseDocumentCalls()).toBe(0);
    expect(bgErrorActive.storageData[RECORDING_KEY]).toMatchObject({ meetingId: MEETING_ID });
  });

  it('does not wipe LOST_KEY or resurrect RECORDING_KEY if markLost arrives before start() finishes persisting storage', async () => {
    const fetchOk = async (url: string) => {
      if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
      if (url.endsWith('/api/extension/me')) {
        return new Response(
          JSON.stringify({
            tokenId: 'tok-1',
            orgId: 'org-1',
            scopes: ['meetings'],
            expiresAt: '2027-01-01T00:00:00Z',
            features: { meetings: true },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const captureStartSent = createDeferred<void>();
    const startReplyDeferred = createDeferred<{ ok: true; meetingId: string; startedAt: number; micMissing: boolean }>();
    const bg = await bootBackground({
      contexts: [],
      fetchMock: fetchOk,
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          captureStartSent.resolve();
          return startReplyDeferred.promise;
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const startPromise = bg.sendAsync(baseStartRequest('stream-early-lost'));
    await captureStartSent.promise;

    // Early lost event for the same meetingId arrives before capture-start response settles.
    bg.sendFireAndForget({
      type: 'lost',
      reason: 'tab_closed',
      meetingId: MEETING_ID,
      title: 'Weekly Sync',
      uploaded: false,
    });
    await vi.waitFor(() => {
      expect(bg.badgeState.text).toBe('!');
    });
    expect(bg.storageData[LOST_KEY]).toMatchObject({ meetingId: MEETING_ID, reason: 'tab_closed' });
    expect(bg.badgeState.text).toBe('!');

    // capture-start now resolves -> start() must detect stoppedRecordingIds and preserve LOST_KEY + '!' badge.
    startReplyDeferred.resolve({ ok: true, meetingId: MEETING_ID, startedAt: 1_700_000_000_000, micMissing: false });
    expect(await startPromise).toEqual({ ok: false, reason: 'setup' });
    expect(bg.storageData[LOST_KEY]).toMatchObject({ meetingId: MEETING_ID, reason: 'tab_closed' });
    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bg.badgeState.text).toBe('!');
    expect(bg.badgeState.color).toBe('#b54708');
  });
});
