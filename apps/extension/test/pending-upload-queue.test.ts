// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for #13393:
// 1. tab_closed and long-recording upload resilience (api.ts transient retries, capture-run.ts uploadSavedDetailed
//    backoff, offscreen.ts upload-keepalive during tab_closed stop, background.ts tabs.onRemoved offscreen survival).
// 2. Automatic pending-recording retry queue (scope isolation, per-recording mutex, sequential bounded concurrency,
//    exponential backoff, online recovery, hard/auth error fallback, and popup UI status rendering in EN/VI).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';
import {
  createClient,
  isAuthUploadError,
  isTransientUploadError,
  LudyError,
  type Client,
} from '../src/api.ts';
import { uploadSaved, uploadSavedDetailed } from '../src/capture-run.ts';
import {
  PENDING_UPLOAD_STATUS_SESSION_KEY,
  pendingScopeKey,
  RECORDING_KEY,
  type PendingUploadQueueSnapshot,
  type RecordingScope,
  type RecordingState,
} from '../src/messages.ts';
import {
  createPendingUploadQueue,
  type ActivePendingUploadScope,
} from '../src/pending-upload-queue.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';
import type { State } from '../src/state.ts';

const MEETING_ID_1 = '13393000-0000-4000-8000-000000000001';
const MEETING_ID_2 = '13393000-0000-4000-8000-000000000002';
const MEETING_ID_3 = '13393000-0000-4000-8000-000000000003';
const FILE_ID_OK = '13393000-0000-4000-8000-0000000000aa';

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

function makeMemoryStore(initial: Array<{ meta: RecordingMeta; chunks: Blob[] }> = []): {
  store: ChunkStore;
  metas: Map<string, RecordingMeta>;
} {
  const metas = new Map<string, RecordingMeta>();
  const blobs = new Map<string, Blob[]>();
  for (const item of initial) {
    metas.set(item.meta.id, item.meta);
    blobs.set(item.meta.id, [...item.chunks]);
  }
  const store: ChunkStore = {
    list: async (scope) => [...metas.values()].filter((m) => scope === undefined || m.scope === scope),
    put: async (meta) => {
      metas.set(meta.id, meta);
    },
    append: async (id, _index, blob) => {
      const list = blobs.get(id) ?? [];
      list.push(blob);
      blobs.set(id, list);
    },
    chunks: async (id) => blobs.get(id) ?? [],
    remove: async (id) => {
      metas.delete(id);
      blobs.delete(id);
    },
  };
  return { store, metas };
}

function makeMeta(overrides: Partial<RecordingMeta> = {}): RecordingMeta {
  return {
    id: 'rec-1',
    scope: 'org-1',
    meetingId: MEETING_ID_1,
    title: 'Long Client Review',
    kind: 'audio',
    mimeType: 'audio/webm',
    startedAt: 1_700_000_000_000,
    elapsedMs: 3_360_000, // 56 minutes
    chunkCount: 2,
    updatedAt: 1_700_003_360_000,
    stopped: 'tab_closed',
    ...overrides,
  };
}

function makeScope(overrides: Partial<ActivePendingUploadScope> = {}): ActivePendingUploadScope {
  return {
    orgId: 'org-1',
    apiAddress: 'https://api.ludy.vn',
    appAddress: 'https://app.ludy.vn',
    token: 'crx_tok_1',
    tokenId: 'tok-1',
    ...overrides,
  };
}

describe('upload error classification and api.ts uploadMedia transient retries (#13393)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('classifies transient, auth, abort, bad-response, and hostile proxy errors safely', () => {
    expect(isTransientUploadError(new TypeError('Failed to fetch'))).toBe(true);
    expect(isTransientUploadError(new DOMException('timed out', 'TimeoutError'))).toBe(true);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 500, 'HTTP 500'))).toBe(true);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 502, 'HTTP 502'))).toBe(true);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 503, 'HTTP 503'))).toBe(true);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 504, 'HTTP 504'))).toBe(true);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 429, 'HTTP 429'))).toBe(true);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 408, 'HTTP 408'))).toBe(true);
    expect(isTransientUploadError(new LudyError('STORAGE_UPLOAD_FAILED', 0, 'Network'))).toBe(true);

    // Permanent / non-retryable errors.
    expect(isTransientUploadError(new DOMException('aborted', 'AbortError'))).toBe(false);
    expect(isTransientUploadError(new LudyError('BAD_RESPONSE', 502, 'Malformed'))).toBe(false);
    expect(isTransientUploadError(new LudyError('INVALID_INPUT', 400, 'Bad input'))).toBe(false);
    expect(isTransientUploadError(new LudyError('NOT_SIGNED_IN', 401, 'Signed out'))).toBe(false);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 401, 'Unauthorized'))).toBe(false);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 403, 'Forbidden'))).toBe(false);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 404, 'Not found'))).toBe(false);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 413, 'Too large'))).toBe(false);
    expect(isTransientUploadError(new LudyError('HTTP_ERROR', 422, 'Invalid'))).toBe(false);
    expect(isTransientUploadError(new Error('plain error'))).toBe(false);

    // Auth errors.
    expect(isAuthUploadError(new LudyError('NOT_SIGNED_IN', 401, 'Signed out'))).toBe(true);
    expect(isAuthUploadError(new LudyError('UNAUTHORIZED', 401, 'Expired'))).toBe(true);
    expect(isAuthUploadError(new LudyError('FORBIDDEN', 403, 'Denied'))).toBe(true);
    expect(isAuthUploadError(new LudyError('HTTP_ERROR', 500, 'Server error'))).toBe(false);

    // Hostile revoked proxy never throws.
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    expect(isTransientUploadError(revocable.proxy)).toBe(false);
    expect(isAuthUploadError(revocable.proxy)).toBe(false);
  });

  it('retries transient 502/network errors on presigned grant and requests a fresh grant on transient finalize errors', async () => {
    vi.useFakeTimers();
    let grantCalls = 0;
    let issuedGrants = 0;
    let stageCalls = 0;
    let finalizeCalls = 0;
    const claimedUploadIds = new Set<string>();
    const finalizedUploadIds: string[] = [];

    const client = createClient('https://api.ludy.vn', 'crx_tok', async (url, init) => {
      if (url.endsWith('/api/files/uploads')) {
        grantCalls += 1;
        if (grantCalls === 1) throw new TypeError('network blip');
        if (grantCalls === 2) return new Response(null, { status: 502 });
        issuedGrants += 1;
        return Response.json({ uploadId: `u-${issuedGrants}`, url: 'https://bucket.example/stage', fields: { key: `k-${issuedGrants}` } });
      }
      if (url === 'https://bucket.example/stage') {
        stageCalls += 1;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith(`/api/meetings/${MEETING_ID_1}/media`)) {
        finalizeCalls += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { uploadId?: string };
        const uploadId = parsed.uploadId ?? '';
        // Simulate server kernel.file.upload.claim rejecting any reused uploadId with 409 UPLOAD_USED.
        if (claimedUploadIds.has(uploadId)) {
          return new Response(JSON.stringify({ code: 'UPLOAD_USED', message: 'Upload grant already used' }), { status: 409 });
        }
        claimedUploadIds.add(uploadId);
        finalizedUploadIds.push(uploadId);
        if (finalizeCalls === 1) return new Response(null, { status: 504 });
        if (finalizeCalls === 2) throw new TypeError('connection reset');
        return Response.json({ fileId: FILE_ID_OK });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const pending = client.uploadMedia({
      meetingId: MEETING_ID_1,
      kind: 'audio',
      file: new File(['long-audio'], 'meeting.webm', { type: 'audio/webm' }),
      lengthSeconds: 3360,
      uploads: 'presigned',
      stopReason: 'tab_closed',
    });

    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ fileId: FILE_ID_OK });
    expect(grantCalls).toBe(5);
    expect(stageCalls).toBe(3);
    expect(finalizeCalls).toBe(3);
    expect(finalizedUploadIds).toEqual(['u-1', 'u-2', 'u-3']);
  });

  it('retries transient 500/network errors on direct upload and never retries non-retryable 4xx', async () => {
    vi.useFakeTimers();
    let directCalls = 0;
    const okClient = createClient('https://api.ludy.vn', 'crx_tok', async () => {
      directCalls += 1;
      if (directCalls === 1) throw new TypeError('offline briefly');
      if (directCalls === 2) return new Response(null, { status: 500 });
      return Response.json({ fileId: FILE_ID_OK });
    });

    const pending = okClient.uploadMedia({
      meetingId: MEETING_ID_1,
      kind: 'audio',
      file: new File(['audio'], 'meeting.webm', { type: 'audio/webm' }),
      lengthSeconds: 120,
      uploads: 'direct',
    });
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ fileId: FILE_ID_OK });
    expect(directCalls).toBe(3);

    // Non-retryable 401/413/422 must fail immediately with 1 attempt.
    for (const status of [400, 401, 403, 404, 413, 422]) {
      let calls = 0;
      const failClient = createClient('https://api.ludy.vn', 'crx_tok', async () => {
        calls += 1;
        return new Response(JSON.stringify({ code: 'ERR', message: `HTTP ${status}` }), { status });
      });
      await expect(
        failClient.uploadMedia({
          meetingId: MEETING_ID_1,
          kind: 'audio',
          file: new File(['audio'], 'meeting.webm', { type: 'audio/webm' }),
          lengthSeconds: 120,
          uploads: 'direct',
        }),
      ).rejects.toMatchObject({ status });
      expect(calls).toBe(1);
    }
  });
});

describe('capture-run uploadSavedDetailed retry and backoff (#13393)', () => {
  it('retries transient TimeoutError and STORAGE_UPLOAD_FAILED with bounded exponential backoff', async () => {
    const meta = makeMeta();
    const { store, metas } = makeMemoryStore([{ meta, chunks: [new Blob(['chunk-data'], { type: 'audio/webm' })] }]);
    const sleeps: number[] = [];
    let attempts = 0;

    const client = {
      uploadMedia: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) throw new DOMException('timeout', 'TimeoutError');
        if (attempts === 2) throw new LudyError('STORAGE_UPLOAD_FAILED', 503, 'Storage busy', undefined, 2500);
        return { fileId: FILE_ID_OK };
      }),
      recordingStopped: vi.fn(async () => undefined),
    } as unknown as Client;

    const res = await uploadSavedDetailed({ store }, client, 'presigned', meta, {
      maxRetries: 2,
      baseDelayMs: 1_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(res).toEqual({ ok: true });
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([1_000, 2_500]);
    expect(metas.has(meta.id)).toBe(false);
    expect(client.recordingStopped).not.toHaveBeenCalled();
  });

  it('stops immediately on auth/4xx errors and skips reportEnded on caller abort', async () => {
    const meta = makeMeta();
    const { store, metas } = makeMemoryStore([{ meta, chunks: [new Blob(['chunk-data'], { type: 'audio/webm' })] }]);

    const authClient = {
      uploadMedia: vi.fn(async () => {
        throw new LudyError('UNAUTHORIZED', 401, 'Token expired');
      }),
      recordingStopped: vi.fn(async () => undefined),
    } as unknown as Client;

    const authRes = await uploadSavedDetailed({ store }, authClient, 'direct', meta, {
      sleep: async () => undefined,
    });
    expect(authRes).toEqual({
      ok: false,
      message: 'Token expired',
      retryable: false,
      authError: true,
      status: 401,
    });
    expect(authClient.uploadMedia).toHaveBeenCalledTimes(1);
    expect(metas.has(meta.id)).toBe(true);

    // uploadSaved keeps its exact backward-compatible return shape.
    const compatRes = await uploadSaved({ store }, authClient, 'direct', meta, {
      sleep: async () => undefined,
    });
    expect(compatRes).toEqual({ ok: false, message: 'Token expired' });

    // Caller abort skips reportEnded and retains chunks in store.
    const abortController = new AbortController();
    const abortClient = {
      uploadMedia: vi.fn(async () => {
        abortController.abort(new DOMException('Cancelled', 'AbortError'));
        throw new DOMException('Cancelled', 'AbortError');
      }),
      recordingStopped: vi.fn(async () => undefined),
    } as unknown as Client;

    const abortRes = await uploadSavedDetailed({ store }, abortClient, 'direct', meta, {
      signal: abortController.signal,
    });
    expect(abortRes.ok).toBe(false);
    if (!abortRes.ok) expect(abortRes.aborted).toBe(true);
    expect(abortClient.recordingStopped).not.toHaveBeenCalled();
    expect(metas.has(meta.id)).toBe(true);
  });
});

describe('offscreen tab_closed long upload keepalive and background tabs.onRemoved survival (#13393)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../src/capture-run.ts');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends periodic upload-keepalive pings during long tab_closed upload and cleans up after lost delivery', async () => {
    vi.resetModules();
    vi.useFakeTimers();

    type RuntimeListener = (raw: unknown, sender: unknown, respond: (res?: unknown) => void) => boolean | undefined;
    const listeners: RuntimeListener[] = [];
    const sentMessages: unknown[] = [];
    const uploadDeferred = createDeferred<{ uploaded: boolean; meetingId: string }>();
    let triggerLost: ((reason: 'tab_closed') => void) | null = null;
    let stopCalls = 0;

    vi.doMock('../src/capture-run.ts', () => ({
      startCapture: async () => ({
        ok: true,
        running: {
          meetingId: MEETING_ID_1,
          startedAt: 1_700_000_000_000,
          micMissing: false,
          elapsedMs: () => 3_360_000,
          onLost: (cb: (reason: 'tab_closed') => void) => {
            triggerLost = cb;
          },
          stop: async () => {
            stopCalls += 1;
            return uploadDeferred.promise;
          },
        },
      }),
    }));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-13393',
        sendMessage: async (msg: unknown) => {
          sentMessages.push(msg);
          return { ok: true };
        },
        onMessage: {
          addListener: (fn: RuntimeListener) => listeners.push(fn),
        },
      },
    });

    await import('../src/offscreen.ts');
    const listener = listeners[0]!;
    const sendOffscreen = (msg: unknown) =>
      new Promise<unknown>((resolve) => {
        let responded = false;
        const handled = listener(msg, { id: 'ext-13393' }, (res) => {
          responded = true;
          resolve(res);
        });
        if (!handled && !responded) resolve(undefined);
      });

    const startReply = await sendOffscreen({
      target: 'offscreen',
      type: 'capture-start',
      address: 'https://api.ludy.vn',
      token: 'crx_tok',
      orgId: 'org-1',
      uploads: 'presigned',
      title: '56-Minute Sync',
      consentMethod: 'told_at_start',
      consentAgreed: true,
      keepVideo: false,
      liveNotes: false,
      streamId: 'stream-long',
    });
    expect(startReply).toMatchObject({ ok: true, meetingId: MEETING_ID_1 });

    // Simulate meeting tab closing mid-recording.
    triggerLost!('tab_closed');
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-status' })).toEqual({ active: true });

    // Advance 35 seconds while the 56-minute recording uploads -> 2 keepalive pings sent, zero ticks.
    await vi.advanceTimersByTimeAsync(35_000);
    const keepalives = sentMessages.filter(
      (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'upload-keepalive',
    );
    expect(keepalives).toEqual([
      { type: 'upload-keepalive', meetingId: MEETING_ID_1 },
      { type: 'upload-keepalive', meetingId: MEETING_ID_1 },
    ]);

    // A concurrent capture-stop coalesces with the in-flight tab_closed upload (no double stop).
    const concurrentStop = sendOffscreen({ target: 'offscreen', type: 'capture-stop' });
    uploadDeferred.resolve({ uploaded: true, meetingId: MEETING_ID_1 });
    expect(await concurrentStop).toEqual({ ok: true, uploaded: true, meetingId: MEETING_ID_1 });
    expect(stopCalls).toBe(1);

    // Lost notification was delivered and keepalive timer stopped cleanly.
    expect(sentMessages.some((m) => (m as { type?: string }).type === 'lost' && (m as { uploaded?: boolean }).uploaded === true)).toBe(true);
    const countAfterFinish = sentMessages.length;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(sentMessages.length).toBe(countAfterFinish);
    expect(await sendOffscreen({ target: 'offscreen', type: 'capture-status' })).toEqual({ active: false });
  });

  it('keeps offscreen alive on chrome.tabs.onRemoved while recording upload is live and acks upload-keepalive', async () => {
    vi.resetModules();

    const localStore: Record<string, unknown> = {
      [RECORDING_KEY]: {
        meetingId: MEETING_ID_1,
        title: '56-Minute Sync',
        startedAt: 1_700_000_000_000,
        keepVideo: false,
        micMissing: false,
        orgId: 'org-1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
        tabId: 42,
      } satisfies RecordingState,
    };
    const runtimeListeners: Array<(raw: unknown, sender: unknown, respond: (res?: unknown) => void) => boolean | void> = [];
    const tabRemovedListeners: Array<(tabId: number, info: { windowId: number; isWindowClosing: boolean }) => void> = [];
    const startupListeners: Array<() => void> = [];
    const closeDocument = vi.fn(async () => undefined);
    let offscreenLive = true;

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-bg-13393',
        getContexts: async () => (offscreenLive ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []),
        sendMessage: async (msg: { target?: string; type?: string }) => {
          if (msg.target === 'offscreen' && msg.type === 'capture-status') {
            return { active: offscreenLive };
          }
          return { ok: true };
        },
        onMessage: { addListener: (fn: (raw: unknown, sender: unknown, respond: (res?: unknown) => void) => boolean | void) => runtimeListeners.push(fn) },
        onStartup: { addListener: (fn: () => void) => startupListeners.push(fn) },
        onInstalled: { addListener: () => undefined },
      },
      storage: {
        local: {
          get: async (keys?: string | string[] | null) => {
            if (!keys) return { ...localStore };
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) if (k in localStore) out[k] = localStore[k];
            return out;
          },
          set: async (items: Record<string, unknown>) => Object.assign(localStore, items),
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete localStore[k];
          },
          clear: async () => undefined,
        },
        session: {
          get: async () => ({}),
          set: async () => undefined,
          remove: async () => undefined,
          clear: async () => undefined,
        },
        onChanged: { addListener: () => undefined },
      },
      tabs: {
        query: async () => [],
        onUpdated: { addListener: () => undefined },
        onActivated: { addListener: () => undefined },
        onRemoved: { addListener: (fn: (tabId: number, info: { windowId: number; isWindowClosing: boolean }) => void) => tabRemovedListeners.push(fn) },
      },
      windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener: () => undefined } },
      permissions: { contains: async () => true, onAdded: { addListener: () => undefined }, onRemoved: { addListener: () => undefined } },
      offscreen: { createDocument: async () => undefined, closeDocument },
      action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined, setTitle: async () => undefined },
      i18n: { getUILanguage: () => 'vi' },
    });

    await import('../src/background.ts');

    // Closing tab 42 while offscreen reports capture-status active=true must NOT close offscreen or delete RECORDING_KEY.
    tabRemovedListeners[0]!(42, { windowId: 1, isWindowClosing: false });
    await new Promise((r) => setTimeout(r, 10));
    expect(closeDocument).not.toHaveBeenCalled();
    expect(localStore[RECORDING_KEY]).toBeDefined();

    // Offscreen upload-keepalive ping is acknowledged cleanly, while tab senders are rejected.
    const keepaliveReply = await new Promise<unknown>((resolve) => {
      runtimeListeners[0]!({ type: 'upload-keepalive', meetingId: MEETING_ID_1 }, { id: 'ext-bg-13393' }, resolve);
    });
    expect(keepaliveReply).toEqual({ ok: true });

    const tabKeepaliveReply = await new Promise<unknown>((resolve) => {
      runtimeListeners[0]!(
        { type: 'upload-keepalive', meetingId: MEETING_ID_1 },
        { id: 'ext-bg-13393', tab: { id: 99 } },
        resolve,
      );
    });
    expect(tabKeepaliveReply).toEqual({ ok: false });

    // Tab-attached senders must never receive pending-upload queue state.
    const tabStatusReply = await new Promise<unknown>((resolve) => {
      runtimeListeners[0]!(
        { type: 'pending-upload:status' },
        { id: 'ext-bg-13393', tab: { id: 99 } },
        resolve,
      );
    });
    expect(tabStatusReply).toEqual({
      ok: false,
      handled: true,
      snapshot: {
        orgId: null,
        address: null,
        tokenId: null,
        activeId: null,
        items: {},
      },
    });

    // Startup reconciliation preserves RECORDING_KEY while offscreen is live, and clears it when offscreen is gone (post-crash).
    startupListeners[0]!();
    await new Promise((r) => setTimeout(r, 10));
    expect(localStore[RECORDING_KEY]).toBeDefined();

    offscreenLive = false;
    startupListeners[0]!();
    await vi.waitFor(() => {
      expect(localStore[RECORDING_KEY]).toBeUndefined();
    });
  });
});

describe('createPendingUploadQueue automatic retry, scope isolation, mutex, and backoff (#13393)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('drains eligible pending recordings sequentially (oldest first) with per-recording mutex and zero duplicates', async () => {
    const rec1 = makeMeta({ id: 'rec-1', meetingId: MEETING_ID_1, startedAt: 1_000 });
    const rec2 = makeMeta({ id: 'rec-2', meetingId: MEETING_ID_2, startedAt: 2_000 });
    const { store, metas } = makeMemoryStore([
      { meta: rec2, chunks: [new Blob(['b2'])] },
      { meta: rec1, chunks: [new Blob(['b1'])] },
    ]);
    const sessionStore: Record<string, unknown> = {};
    const scope = makeScope();
    const scopeMap: Record<string, RecordingScope> = {
      [MEETING_ID_1]: { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' },
      [MEETING_ID_2]: { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' },
    };

    const uploadOrder: string[] = [];
    let activeCount = 0;
    let maxConcurrent = 0;
    const uploadedHooks: string[] = [];
    const firstGate = createDeferred<void>();

    const queue = createPendingUploadQueue({
      getStore: () => store,
      getSessionArea: () => ({
        get: async () => ({ ...sessionStore }),
        set: async (items) => {
          Object.assign(sessionStore, items);
        },
        remove: async (k) => {
          delete sessionStore[k];
        },
      }),
      resolveActiveScope: async () => scope,
      isScopeStillActive: async () => true,
      readActiveRecordingMeetingId: async () => null,
      readPendingScopes: async () => scopeMap,
      scopeMatchesActive: (s, a) => s.orgId === a.orgId && s.address === a.apiAddress && s.tokenId === a.tokenId,
      resolveUploadMode: async () => 'presigned',
      uploadRecording: async (s, _sc, _uploads, meta) => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        uploadOrder.push(meta.id);
        if (meta.id === 'rec-1') await firstGate.promise;
        await s.remove(meta.id);
        activeCount -= 1;
        return { ok: true };
      },
      onUploaded: (meta) => {
        uploadedHooks.push(meta.id);
      },
    });

    // Fire concurrent triggers (startup + popup_open + online): mutex must prevent duplicates and enforce sequential drain.
    await Promise.all([
      queue.trigger('startup'),
      queue.trigger('popup_open'),
      queue.trigger('online'),
    ]);
    await vi.waitFor(() => {
      const snap = queue.getSnapshot();
      expect(snap.orgId).toBe('org-1');
      expect(snap.activeId).toBe('rec-1');
    });

    firstGate.resolve();
    await queue.waitForIdle();

    expect(uploadOrder).toEqual(['rec-1', 'rec-2']);
    expect(uploadedHooks).toEqual(['rec-1', 'rec-2']);
    expect(maxConcurrent).toBe(1);
    expect(metas.size).toBe(0);
    expect(sessionStore[PENDING_UPLOAD_STATUS_SESSION_KEY]).toBeUndefined();
  });

  it('enforces strict org/address/tokenId isolation, skips active recording, and aborts on scope change', async () => {
    const ownActive = makeMeta({ id: 'rec-active', meetingId: MEETING_ID_1, startedAt: 1_000 });
    const ownPending = makeMeta({ id: 'rec-own', meetingId: MEETING_ID_2, startedAt: 2_000 });
    const wrongToken = makeMeta({ id: 'rec-wrong-tok', meetingId: MEETING_ID_3, startedAt: 3_000 });
    const otherOrg = makeMeta({ id: 'rec-org2', scope: 'org-2', meetingId: '13393000-0000-4000-8000-000000000004', startedAt: 4_000 });
    const { store } = makeMemoryStore([
      { meta: ownActive, chunks: [new Blob(['a'])] },
      { meta: ownPending, chunks: [new Blob(['b'])] },
      { meta: wrongToken, chunks: [new Blob(['c'])] },
      { meta: otherOrg, chunks: [new Blob(['d'])] },
    ]);

    const uploadedIds: string[] = [];
    let currentScope: ActivePendingUploadScope | null = null; // Signed out initially.
    const scopeMap: Record<string, RecordingScope | null> = {
      [MEETING_ID_1]: { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' },
      [MEETING_ID_2]: { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' },
      [MEETING_ID_3]: { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-OTHER' },
    };
    const inFlightDeferred = createDeferred<void>();
    let observedAbort = false;

    const queue = createPendingUploadQueue({
      getStore: () => store,
      getSessionArea: () => null,
      resolveActiveScope: async () => currentScope,
      isScopeStillActive: async (s) => currentScope !== null && currentScope.orgId === s.orgId && currentScope.tokenId === s.tokenId,
      readActiveRecordingMeetingId: async () => MEETING_ID_1,
      readPendingScopes: async () => scopeMap,
      scopeMatchesActive: (s, a) => s.orgId === a.orgId && s.address === a.apiAddress && s.tokenId === a.tokenId,
      resolveUploadMode: async () => 'direct',
      uploadRecording: async (_s, _sc, _uploads, meta, signal) => {
        uploadedIds.push(meta.id);
        signal.addEventListener('abort', () => {
          observedAbort = true;
          inFlightDeferred.resolve();
        });
        await inFlightDeferred.promise;
        return { ok: false, message: 'Aborted', retryable: true, authError: false, aborted: true };
      },
    });

    // Signed out: never uploads anything.
    await queue.trigger('startup');
    await queue.waitForIdle();
    expect(uploadedIds).toEqual([]);

    // Sign in as org-1/tok-1: only rec-own is eligible (rec-active is recording, rec-wrong-tok has wrong tokenId, rec-org2 is org-2).
    currentScope = makeScope();
    await queue.trigger('popup_open');
    await vi.waitFor(() => {
      expect(uploadedIds).toEqual(['rec-own']);
    });

    // Switch org mid-upload -> aborts immediately and wipes snapshot.
    currentScope = makeScope({ orgId: 'org-2', token: 'crx_tok_2', tokenId: 'tok-2' });
    await queue.resetForScopeChange();
    await queue.waitForIdle();
    expect(observedAbort).toBe(true);
    expect(queue.getSnapshot()).toEqual({
      orgId: null,
      address: null,
      tokenId: null,
      activeId: null,
      items: {},
    });
  });

  it('applies bounded exponential backoff for transient errors, recovers on online, and stops immediately on auth/hard errors', async () => {
    vi.useFakeTimers();
    let fakeNow = 1_700_000_000_000;
    const rec = makeMeta({ id: 'rec-retry', meetingId: MEETING_ID_1 });
    const { store, metas } = makeMemoryStore([{ meta: rec, chunks: [new Blob(['audio'])] }]);
    const scope = makeScope();
    const scopeMap: Record<string, RecordingScope> = {
      [MEETING_ID_1]: { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' },
    };

    let attempt = 0;
    let mode: 'transient_then_ok' | 'always_transient' | 'auth_fail' | 'hard_fail' = 'always_transient';

    const queue = createPendingUploadQueue({
      getStore: () => store,
      getSessionArea: () => null,
      resolveActiveScope: async () => scope,
      isScopeStillActive: async () => true,
      readActiveRecordingMeetingId: async () => null,
      readPendingScopes: async () => scopeMap,
      scopeMatchesActive: (s, a) => s.orgId === a.orgId && s.address === a.apiAddress && s.tokenId === a.tokenId,
      resolveUploadMode: async () => 'direct',
      uploadRecording: async (s, _sc, _uploads, meta) => {
        attempt += 1;
        if (mode === 'always_transient') {
          return { ok: false, message: 'Network down', retryable: true, authError: false };
        }
        if (mode === 'transient_then_ok') {
          await s.remove(meta.id);
          return { ok: true };
        }
        if (mode === 'auth_fail') {
          return { ok: false, message: 'Token expired', retryable: false, authError: true, status: 401 };
        }
        return { ok: false, message: 'Payload too large', retryable: false, authError: false, status: 413 };
      },
      now: () => fakeNow,
      retryDelaysMs: [1_000, 2_000],
    });

    // 1 initial attempt + 2 backoff retries (1s, 2s) = 3 attempts -> exhausted -> phase: 'failed'.
    await queue.trigger('startup');
    await queue.waitForIdle();
    expect(attempt).toBe(1);
    expect(queue.getSnapshot().items['rec-retry']?.phase).toBe('retrying');

    fakeNow += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    await queue.waitForIdle();
    expect(attempt).toBe(2);
    expect(queue.getSnapshot().items['rec-retry']?.phase).toBe('retrying');

    fakeNow += 2_000;
    await vi.advanceTimersByTimeAsync(2_000);
    await queue.waitForIdle();
    expect(attempt).toBe(3);
    expect(queue.getSnapshot().items['rec-retry']?.phase).toBe('failed');

    // Network comes back online -> exhausted transient item resets and uploads automatically.
    mode = 'transient_then_ok';
    await queue.trigger('online');
    await queue.waitForIdle();
    expect(attempt).toBe(4);
    expect(metas.has('rec-retry')).toBe(false);
    expect(queue.getSnapshot().items['rec-retry']).toBeUndefined();

    // Auth error stops immediately without backoff and does NOT auto-retry on 'online', only on explicit retryOne().
    const recAuth = makeMeta({ id: 'rec-auth', meetingId: MEETING_ID_2 });
    await store.put(recAuth);
    await store.append(recAuth.id, 0, new Blob(['audio']));
    scopeMap[MEETING_ID_2] = { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' };
    mode = 'auth_fail';
    attempt = 0;

    await queue.trigger('popup_open');
    await queue.waitForIdle();
    expect(attempt).toBe(1);
    expect(queue.getSnapshot().items['rec-auth']?.phase).toBe('auth_error');

    await queue.trigger('online');
    await queue.waitForIdle();
    expect(attempt).toBe(1);

    // Explicit user fallback click ("Upload again" -> retryOne) retries immediately and succeeds.
    mode = 'transient_then_ok';
    await queue.retryOne('rec-auth');
    await queue.waitForIdle();
    expect(attempt).toBe(2);
    expect(metas.has('rec-auth')).toBe(false);
  });

  it('cancels an in-flight upload cleanly when cancelRecording is called before discard', async () => {
    const rec = makeMeta({ id: 'rec-cancel', meetingId: MEETING_ID_1 });
    const { store } = makeMemoryStore([{ meta: rec, chunks: [new Blob(['audio'])] }]);
    const scope = makeScope();
    const scopeMap: Record<string, RecordingScope> = {
      [MEETING_ID_1]: { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' },
    };
    const gate = createDeferred<void>();
    let aborted = false;
    let uploadCalls = 0;

    const queue = createPendingUploadQueue({
      getStore: () => store,
      getSessionArea: () => null,
      resolveActiveScope: async () => scope,
      isScopeStillActive: async () => true,
      readActiveRecordingMeetingId: async () => null,
      readPendingScopes: async () => scopeMap,
      scopeMatchesActive: (s, a) => s.orgId === a.orgId && s.address === a.apiAddress && s.tokenId === a.tokenId,
      resolveUploadMode: async () => 'direct',
      uploadRecording: async (_s, _sc, _uploads, _meta, signal) => {
        uploadCalls += 1;
        signal.addEventListener('abort', () => {
          aborted = true;
          gate.resolve();
        });
        await gate.promise;
        return { ok: false, message: 'Aborted', retryable: true, authError: false, aborted: true };
      },
    });

    await queue.trigger('popup_open');
    await vi.waitFor(() => {
      expect(queue.getSnapshot().activeId).toBe('rec-cancel');
    });

    const afterCancel = await queue.cancelRecording('rec-cancel');
    await queue.waitForIdle();
    expect(aborted).toBe(true);
    expect(uploadCalls).toBe(1);
    expect(afterCancel.activeId).toBeNull();
    expect(afterCancel.items['rec-cancel']).toBeUndefined();

    // Even if discard hasn't removed the record from IndexedDB yet, a follow-up trigger must not re-upload it.
    await queue.trigger('popup_open');
    await queue.waitForIdle();
    expect(uploadCalls).toBe(1);
  });

  it('fails closed when reading active recording state throws so live captures are never uploaded', async () => {
    const rec = makeMeta({ id: 'rec-live', meetingId: MEETING_ID_1 });
    const { store, metas } = makeMemoryStore([{ meta: rec, chunks: [new Blob(['audio'])] }]);
    const scope = makeScope();
    const scopeMap: Record<string, RecordingScope> = {
      [MEETING_ID_1]: { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' },
    };
    const uploadRecording = vi.fn(async () => ({ ok: true as const }));

    const queue = createPendingUploadQueue({
      getStore: () => store,
      getSessionArea: () => null,
      resolveActiveScope: async () => scope,
      isScopeStillActive: async () => true,
      readActiveRecordingMeetingId: async () => {
        throw new Error('storage read failed');
      },
      readPendingScopes: async () => scopeMap,
      scopeMatchesActive: (s, a) => s.orgId === a.orgId && s.address === a.apiAddress && s.tokenId === a.tokenId,
      resolveUploadMode: async () => 'direct',
      uploadRecording,
    });

    await queue.trigger('startup');
    await queue.waitForIdle();
    expect(uploadRecording).not.toHaveBeenCalled();
    expect(metas.has('rec-live')).toBe(true);
  });

  it('preserves terminal failure state beyond 64 pending items while capping exported snapshot to 64 items', async () => {
    const entries: Array<{ meta: RecordingMeta; chunks: Blob[] }> = [];
    const scopeMap: Record<string, RecordingScope> = {};
    for (let i = 0; i < 66; i += 1) {
      const hex = i.toString(16).padStart(4, '0');
      const meetingId = `13393000-0000-4000-8000-00000000${hex}`;
      entries.push({
        meta: makeMeta({ id: `rec-${i}`, meetingId, startedAt: 1_000 + i }),
        chunks: [new Blob(['a'])],
      });
      scopeMap[meetingId] = { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' };
    }
    const { store } = makeMemoryStore(entries);
    const scope = makeScope();
    let uploadCalls = 0;

    const queue = createPendingUploadQueue({
      getStore: () => store,
      getSessionArea: () => null,
      resolveActiveScope: async () => scope,
      isScopeStillActive: async () => true,
      readActiveRecordingMeetingId: async () => null,
      readPendingScopes: async () => scopeMap,
      scopeMatchesActive: (s, a) => s.orgId === a.orgId && s.address === a.apiAddress && s.tokenId === a.tokenId,
      resolveUploadMode: async () => 'direct',
      uploadRecording: async () => {
        uploadCalls += 1;
        return { ok: false, message: 'Too large', retryable: false, authError: false, status: 413 };
      },
    });

    await queue.trigger('startup');
    await queue.waitForIdle();
    // Each of the 66 permanently failing items is tried exactly once (no eviction loop),
    // while the serialized snapshot stays capped at 64 items.
    expect(uploadCalls).toBe(66);
    expect(Object.keys(queue.getSnapshot().items).length).toBe(64);
  });

  it('drains the new org after resetForScopeChange even if the old drain was still resolving scope', async () => {
    const recOrg2 = makeMeta({ id: 'rec-org2', scope: 'org-2', meetingId: MEETING_ID_2 });
    const { store, metas } = makeMemoryStore([{ meta: recOrg2, chunks: [new Blob(['b2'])] }]);
    const scope1 = makeScope({ orgId: 'org-1', token: 'crx_tok_1', tokenId: 'tok-1' });
    const scope2 = makeScope({ orgId: 'org-2', token: 'crx_tok_2', tokenId: 'tok-2' });
    const scopeMap: Record<string, RecordingScope> = {
      [MEETING_ID_2]: { orgId: 'org-2', address: 'https://api.ludy.vn', tokenId: 'tok-2' },
    };

    const firstScopeDeferred = createDeferred<ActivePendingUploadScope | null>();
    let activeScope: ActivePendingUploadScope = scope1;
    let firstResolveCall = true;
    const uploadedIds: string[] = [];

    const queue = createPendingUploadQueue({
      getStore: () => store,
      getSessionArea: () => null,
      resolveActiveScope: async () => {
        if (firstResolveCall) {
          firstResolveCall = false;
          return firstScopeDeferred.promise;
        }
        return activeScope;
      },
      isScopeStillActive: async (s) => s.orgId === activeScope.orgId && s.tokenId === activeScope.tokenId,
      readActiveRecordingMeetingId: async () => null,
      readPendingScopes: async () => scopeMap,
      scopeMatchesActive: (s, a) => s.orgId === a.orgId && s.address === a.apiAddress && s.tokenId === a.tokenId,
      resolveUploadMode: async () => 'direct',
      uploadRecording: async (s, _sc, _uploads, meta) => {
        uploadedIds.push(meta.id);
        await s.remove(meta.id);
        return { ok: true };
      },
    });

    // Start drain for org-1, stalled inside resolveActiveScope (before activeUploadPromise exists).
    void queue.trigger('startup');

    // Switch to org-2 and reset while old drain is still awaiting firstScopeDeferred.
    activeScope = scope2;
    const resetPromise = queue.resetForScopeChange();
    firstScopeDeferred.resolve(scope1);
    await resetPromise;

    await queue.trigger('startup');
    await queue.waitForIdle();
    expect(uploadedIds).toEqual(['rec-org2']);
    expect(metas.has('rec-org2')).toBe(false);
  });
});

describe('popup automatic pending upload UI and EN/VI strings (#13393)', () => {
  afterEach(() => {
    vi.doUnmock('@ludy/meeting-recorder');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('provides distinct, em-dash-free EN and VI strings for automatic pending upload states', () => {
    const keys = ['pendingAutoUploading', 'pendingAutoRetrying', 'pendingAutoFailed', 'pendingAutoAuthError'] as const;
    for (const key of keys) {
      expect(VIETNAMESE[key].trim().length).toBeGreaterThan(0);
      expect(ENGLISH[key].trim().length).toBeGreaterThan(0);
      expect(VIETNAMESE[key]).not.toBe(ENGLISH[key]);
      expect(VIETNAMESE[key]).not.toContain('\u2014');
      expect(ENGLISH[key]).not.toContain('\u2014');
    }
  });

  it('shows automatic upload status while draining, reveals Upload again fallback on hard/auth error, and triggers on online', async () => {
    vi.resetModules();

    class FakeEl {
      tag: string;
      attrs = new Map<string, string>();
      children: Array<FakeEl | string> = [];
      listeners = new Map<string, Array<(event?: unknown) => void>>();
      parentElement: FakeEl | null = null;
      disabled = false;
      hidden = false;
      checked = false;
      value = '';
      textContent = '';
      className = '';
      lang = '';
      open = false;
      isConnected = true;

      constructor(tag: string) {
        this.tag = tag.toUpperCase();
      }
      setAttribute(name: string, value: string): void {
        this.attrs.set(name, value);
        if (name === 'class') this.className = value;
      }
      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      }
      removeAttribute(name: string): void {
        this.attrs.delete(name);
      }
      append(...nodes: Array<FakeEl | string>): void {
        for (const n of nodes) {
          if (n instanceof FakeEl) n.parentElement = this;
          this.children.push(n);
        }
      }
      replaceChildren(...nodes: Array<FakeEl | string>): void {
        this.children = [];
        this.append(...nodes);
      }
      addEventListener(type: string, fn: (event?: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      click(): void {
        if (this.disabled) return;
        for (const fn of this.listeners.get('click') ?? []) fn();
      }
      focus(): void {}
      remove(): void {}
      findById(id: string): FakeEl | null {
        if (this.attrs.get('id') === id) return this;
        for (const c of this.children) {
          if (c instanceof FakeEl) {
            const hit = c.findById(id);
            if (hit) return hit;
          }
        }
        return null;
      }
      allText(): string {
        if (this.children.length === 0) return this.textContent;
        return this.children.map((c) => (typeof c === 'string' ? c : c.allText())).join('');
      }
    }

    const root = new FakeEl('div');
    root.setAttribute('id', 'root');
    const windowListeners = new Map<string, Array<() => void>>();
    const storageChangedListeners: Array<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void> = [];

    const recMeta = makeMeta({ id: 'rec-ui-1', meetingId: MEETING_ID_1, title: 'Customer Sync' });
    const { store } = makeMemoryStore([{ meta: recMeta, chunks: [new Blob(['audio'])] }]);

    vi.doMock('@ludy/meeting-recorder', async () => {
      const actual = await vi.importActual<typeof import('@ludy/meeting-recorder')>('@ludy/meeting-recorder');
      return { ...actual, createIndexedDbChunkStore: () => store };
    });

    const signedInState: State = {
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      activeOrg: 'org-1',
      accounts: {
        'org-1': {
          orgId: 'org-1',
          orgSlug: 'dos',
          orgName: 'DOS',
          token: 'crx_tok_1',
          tokenId: 'tok-1',
          expiresAt: '2027-01-01T00:00:00Z',
        },
      },
      enabled: { meetings: true },
    };

    const localStore: Record<string, unknown> = {
      'ludy-extension-state': signedInState,
      [pendingScopeKey(MEETING_ID_1)]: { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' },
    };
    const sessionStore: Record<string, unknown> = {};
    const sentMessages: Array<Record<string, unknown>> = [];

    let currentSnapshot: PendingUploadQueueSnapshot = {
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
      activeId: 'rec-ui-1',
      items: {
        'rec-ui-1': {
          id: 'rec-ui-1',
          meetingId: MEETING_ID_1,
          phase: 'uploading',
          attempts: 0,
        },
      },
    };

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : root.findById(id)),
      createElement: (tag: string) => new FakeEl(tag),
      documentElement: { lang: 'vi' },
      title: 'Ludy',
      querySelectorAll: () => [],
    });
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: () => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(fn);
        windowListeners.set(type, list);
      },
    });
    vi.stubGlobal('navigator', { userAgent: 'Chrome/130' });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/api/extension/me')) {
        return Response.json({
          tokenId: 'tok-1',
          orgId: 'org-1',
          orgName: 'DOS',
          scopes: ['meetings'],
          expiresAt: '2027-01-01T00:00:00Z',
          features: { meetings: true },
        });
      }
      if (url.endsWith('/api/rpc/meetings/linkTargets')) {
        return Response.json({ json: { projects: [], parties: [] } });
      }
      return Response.json({});
    });
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-popup-13393',
        getManifest: () => ({ version: '1.0.0' }),
        getURL: (p: string) => `chrome-extension://ext-popup-13393/${p}`,
        sendMessage: async (msg: Record<string, unknown>) => {
          sentMessages.push(msg);
          if (msg.type === 'pending-upload:trigger' || msg.type === 'pending-upload:retry-one') {
            if (msg.type === 'pending-upload:retry-one') {
              currentSnapshot = {
                ...currentSnapshot,
                activeId: 'rec-ui-1',
                items: {
                  'rec-ui-1': { id: 'rec-ui-1', meetingId: MEETING_ID_1, phase: 'uploading', attempts: 0 },
                },
              };
            }
            return { ok: true, handled: true, snapshot: currentSnapshot };
          }
          return { ok: true };
        },
      },
      storage: {
        local: {
          get: async (keys?: string | string[] | null) => {
            if (!keys) return { ...localStore };
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) if (k in localStore) out[k] = localStore[k];
            return out;
          },
          set: async (items: Record<string, unknown>) => Object.assign(localStore, items),
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete localStore[k];
          },
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            if (!keys) return { ...sessionStore };
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) if (k in sessionStore) out[k] = sessionStore[k];
            return out;
          },
          set: async (items: Record<string, unknown>) => Object.assign(sessionStore, items),
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionStore[k];
          },
        },
        onChanged: {
          addListener: (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) =>
            storageChangedListeners.push(fn),
          removeListener: () => undefined,
        },
      },
      tabs: { query: async () => [{ id: 1, url: 'https://example.com', title: 'Example', active: true }] },
      permissions: { contains: async () => true },
      i18n: { getUILanguage: () => 'vi' },
      action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
    });

    await import('../src/popup.ts');

    // 1. On popup open with active auto-upload: shows automatic status, hides manual "Upload again", disables Discard while uploading.
    await vi.waitFor(() => {
      const status = root.findById('pending-status-rec-ui-1');
      expect(status?.allText()).toBe(VIETNAMESE.pendingAutoUploading);
    });
    expect(root.findById('pending-retry-rec-ui-1')).toBeNull();
    expect(root.findById('pending-discard-rec-ui-1')?.disabled).toBe(true);
    expect(sentMessages.some((m) => m.type === 'pending-upload:trigger' && m.reason === 'popup_open')).toBe(true);

    // 2. Session snapshot transitions to auth_error -> shows auth error note + explicit "Upload again" fallback button.
    const failedSnapshot: PendingUploadQueueSnapshot = {
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
      activeId: null,
      items: {
        'rec-ui-1': {
          id: 'rec-ui-1',
          meetingId: MEETING_ID_1,
          phase: 'auth_error',
          attempts: 1,
        },
      },
    };
    sessionStore[PENDING_UPLOAD_STATUS_SESSION_KEY] = failedSnapshot;
    for (const listener of storageChangedListeners) {
      listener({ [PENDING_UPLOAD_STATUS_SESSION_KEY]: { newValue: failedSnapshot } }, 'session');
    }

    await vi.waitFor(() => {
      expect(root.findById('pending-status-rec-ui-1')?.allText()).toBe(VIETNAMESE.pendingAutoAuthError);
      expect(root.findById('pending-retry-rec-ui-1')).not.toBeNull();
    });

    // 3. Clicking explicit fallback "Upload again" delegates through background pending-upload:retry-one mutex.
    root.findById('pending-retry-rec-ui-1')!.click();
    await vi.waitFor(() => {
      expect(sentMessages.some((m) => m.type === 'pending-upload:retry-one' && m.id === 'rec-ui-1')).toBe(true);
      expect(root.findById('pending-status-rec-ui-1')?.allText()).toBe(VIETNAMESE.pendingAutoUploading);
    });

    // 4. Firing window 'online' triggers background pending-upload:trigger with reason 'online'.
    for (const fn of windowListeners.get('online') ?? []) fn();
    await vi.waitFor(() => {
      expect(sentMessages.some((m) => m.type === 'pending-upload:trigger' && m.reason === 'online')).toBe(true);
    });
  });
});
