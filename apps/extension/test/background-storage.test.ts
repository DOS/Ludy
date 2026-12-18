// SPDX-License-Identifier: AGPL-3.0-only
// The background worker restricts chrome.storage.local to trusted contexts at startup, so the bearer token cannot be read
// from a content-script context (#5854); a failure never stops the worker and never logs storage content.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOST_KEY, pendingScopeKey, RECORDING_KEY, type RecordingState } from '../src/messages.ts';
import { RECENT_MEETINGS_KEY, recentMeetingsAccountKey, type RecentMeetingEntry } from '../src/recent-meetings.ts';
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

const TEST_MEETING_ID = '99960000-0000-4000-8000-000000000001';
const TEST_MEETING_ID_2 = '99960000-0000-4000-8000-000000000002';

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

function makeStartRequest(streamId = 'stream-9996') {
  return {
    type: 'start' as const,
    title: 'Weekly Sync',
    consentMethod: 'told_at_start',
    consentAgreed: true,
    keepVideo: false,
    liveNotes: false,
    streamId,
  };
}

function makeFetchOk() {
  return async (url: string) => {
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
}

async function bootBackgroundWorker(opts: {
  storage?: Record<string, unknown>;
  getContexts?: () => Promise<Array<Record<string, unknown>>>;
  sendMessage?: (msg: { target?: string; type?: string }) => Promise<unknown>;
  onStorageGet?: (keys: string | string[], fallback: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>;
  onStorageSet?: (items: Record<string, unknown>, fallback: () => Promise<void>) => Promise<void>;
  onStorageRemove?: (key: string, fallback: () => Promise<void>) => Promise<void>;
  fetchMock?: (url: string) => Promise<Response>;
}) {
  vi.resetModules();
  const storageData: Record<string, unknown> = {
    'ludy-extension-state': baseAccountState(),
    ...opts.storage,
  };
  const listeners: RuntimeListener[] = [];
  const badgeState = { text: '', color: '', title: 'Ludy' };
  let closeDocumentCalls = 0;

  vi.stubGlobal('navigator', { language: 'vi-VN' });
  if (opts.fetchMock) vi.stubGlobal('fetch', opts.fetchMock);

  const defaultGet = async (keys: string | string[]) => {
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
  };
  const defaultSet = async (items: Record<string, unknown>) => {
    Object.assign(storageData, items);
  };
  const defaultRemove = async (key: string) => {
    delete storageData[key];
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
    },
    action: {
      setBadgeText: async (details: { text: string }) => {
        badgeState.text = details.text;
      },
      setBadgeBackgroundColor: async (details: { color: string }) => {
        badgeState.color = details.color;
      },
      setTitle: async (details: { title: string }) => {
        badgeState.title = details.title;
      },
    },
    runtime: {
      id: 'ext-bg-9996',
      getContexts: opts.getContexts ?? (async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }]),
      sendMessage: async (msg: { target?: string; type?: string }) => {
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
      const handled = listeners[0]!(msg, { id: 'ext-bg-9996' }, resolve);
      expect(handled).toBe(true);
    });

  return {
    storageData,
    badgeState,
    getCloseDocumentCalls: () => closeDocumentCalls,
    sendAsync,
  };
}

async function startWorker(setAccessLevel: unknown): Promise<{ listeners: number }> {
  vi.resetModules();
  let listeners = 0;
  vi.stubGlobal('navigator', { language: 'vi-VN' });
  vi.stubGlobal('chrome', {
    i18n: { getUILanguage: () => 'vi' },
    runtime: {
      id: 'test-ext-id',
      onMessage: {
        addListener: () => {
          listeners += 1;
        },
      },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => undefined,
        remove: async () => undefined,
        ...(setAccessLevel !== undefined ? { setAccessLevel } : {}),
      },
    },
  });
  await import('../src/background.ts');
  // Let the startup call and its rejection handler settle.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { listeners };
}

describe('background worker storage access level (#5854)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sets storage.local to trusted contexts once at startup', async () => {
    const setAccessLevel = vi.fn(async (_options: { accessLevel: string }) => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { listeners } = await startWorker(setAccessLevel);
    expect(setAccessLevel).toHaveBeenCalledTimes(1);
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
    expect(warn).not.toHaveBeenCalled();
    expect(listeners).toBe(1);
  });

  it('survives a rejection, logging only the error name and never its message', async () => {
    const failure = Object.assign(new Error('crx_secret_token_value'), { name: 'AccessLevelError' });
    const setAccessLevel = vi.fn(async (_options: { accessLevel: string }) => {
      throw failure;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { listeners } = await startWorker(setAccessLevel);
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain('AccessLevelError');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('crx_secret_token_value');
    expect(listeners).toBe(1);
  });

  it('survives a browser without the call (it throws synchronously or is missing)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const thrower = vi.fn(() => {
      throw new TypeError('not a function');
    });
    expect((await startWorker(thrower)).listeners).toBe(1);
    expect((await startWorker(undefined)).listeners).toBe(1);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('background worker capture races and no-receiver cleanup (#9996)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('removes stale LOST_KEY before capture-start and preserves scoped LOST_KEY + pendingScopeKey when lost arrives before RECORDING_KEY is written', async () => {
    const captureStartSent = createDeferred<void>();
    const startReplyDeferred = createDeferred<{ ok: true; meetingId: string; startedAt: number; micMissing: boolean }>();
    let staleLostPresentAtCaptureStart: unknown = 'unchecked';

    const bg = await bootBackgroundWorker({
      storage: {
        [LOST_KEY]: {
          meetingId: 'stale-previous-meeting',
          title: 'Old Call',
          reason: 'tab_closed',
          at: 1_700_000_000_000,
          uploaded: true,
        },
      },
      getContexts: async () => [],
      fetchMock: makeFetchOk(),
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          staleLostPresentAtCaptureStart = bg.storageData[LOST_KEY];
          captureStartSent.resolve();
          return startReplyDeferred.promise;
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const startPromise = bg.sendAsync(makeStartRequest('stream-early-lost-1'));
    await captureStartSent.promise;
    // Stale LOST_KEY from the prior recording must already be removed before capture-start reaches offscreen.
    expect(staleLostPresentAtCaptureStart).toBeUndefined();

    // Early lost arrives before capture-start settles and before RECORDING_KEY is persisted.
    await bg.sendAsync({
      type: 'lost',
      reason: 'tab_closed',
      meetingId: TEST_MEETING_ID,
      title: 'Weekly Sync',
      uploaded: false,
    });

    expect(bg.storageData[LOST_KEY]).toMatchObject({
      meetingId: TEST_MEETING_ID,
      reason: 'tab_closed',
      uploaded: false,
      orgId: 'org-1',
      tokenId: 'tok-1',
      address: 'https://api.ludy.vn',
    });
    expect(bg.storageData[pendingScopeKey(TEST_MEETING_ID)]).toEqual({
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    });
    expect(bg.badgeState.text).toBe('!');

    // capture-start now resolves -> start() must not wipe LOST_KEY, must not persist RECORDING_KEY, and must not double-close offscreen.
    startReplyDeferred.resolve({
      ok: true,
      meetingId: TEST_MEETING_ID,
      startedAt: 1_700_000_000_000,
      micMissing: false,
    });
    expect(await startPromise).toEqual({ ok: false, reason: 'setup' });
    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bg.storageData[LOST_KEY]).toMatchObject({
      meetingId: TEST_MEETING_ID,
      orgId: 'org-1',
      tokenId: 'tok-1',
      uploaded: false,
    });
    expect(bg.storageData[pendingScopeKey(TEST_MEETING_ID)]).toEqual({
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    });
    expect(bg.badgeState.text).toBe('!');
    expect(bg.badgeState.title).toBe(VIETNAMESE.lostTitle);
    expect(bg.getCloseDocumentCalls()).toBe(1);
  });

  it('preserves scoped LOST_KEY and pendingScopeKey when lost arrives while start() is awaiting storage.local.set', async () => {
    const setEntered = createDeferred<void>();
    const releaseSet = createDeferred<void>();
    let intercepted = false;

    const bg = await bootBackgroundWorker({
      getContexts: async () => [],
      fetchMock: makeFetchOk(),
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          return {
            ok: true,
            meetingId: TEST_MEETING_ID_2,
            startedAt: 1_700_000_000_000,
            micMissing: false,
          };
        }
        return { ok: false, reason: 'idle' };
      },
      onStorageSet: async (items, fallback) => {
        if (RECORDING_KEY in items && !intercepted) {
          intercepted = true;
          setEntered.resolve();
          await releaseSet.promise;
        }
        await fallback();
      },
    });

    const startPromise = bg.sendAsync(makeStartRequest('stream-mid-set-lost'));
    await setEntered.promise;

    await bg.sendAsync({
      type: 'lost',
      reason: 'storage_full',
      meetingId: TEST_MEETING_ID_2,
      title: 'Weekly Sync',
      uploaded: false,
    });

    expect(bg.storageData[LOST_KEY]).toMatchObject({
      meetingId: TEST_MEETING_ID_2,
      reason: 'storage_full',
      uploaded: false,
      orgId: 'org-1',
      tokenId: 'tok-1',
      address: 'https://api.ludy.vn',
    });
    expect(bg.storageData[pendingScopeKey(TEST_MEETING_ID_2)]).toEqual({
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    });

    releaseSet.resolve();
    expect(await startPromise).toEqual({ ok: false, reason: 'setup' });
    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bg.storageData[LOST_KEY]).toMatchObject({
      meetingId: TEST_MEETING_ID_2,
      orgId: 'org-1',
      tokenId: 'tok-1',
      uploaded: false,
    });
    expect(bg.storageData[pendingScopeKey(TEST_MEETING_ID_2)]).toEqual({
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    });
    expect(bg.badgeState.text).toBe('!');
    expect(bg.getCloseDocumentCalls()).toBe(1);
  });

  it('serializes concurrent capture-stop and lost (uploaded: true), preserving LOST_KEY scoping, non-zero recent duration, and single closeOffscreen', async () => {
    const nowMs = Date.now();
    const recording: RecordingState = {
      meetingId: TEST_MEETING_ID,
      title: 'Client Kickoff',
      startedAt: nowMs - 45_000,
      keepVideo: false,
      micMissing: false,
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    };
    const captureStopDeferred = createDeferred<{ ok: true; uploaded: boolean; meetingId: string }>();
    const captureStopSent = createDeferred<void>();

    const bg = await bootBackgroundWorker({
      storage: {
        [RECORDING_KEY]: recording,
        [pendingScopeKey(TEST_MEETING_ID)]: {
          orgId: 'org-1',
          address: 'https://api.ludy.vn',
          tokenId: 'tok-1',
        },
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') {
          captureStopSent.resolve();
          return captureStopDeferred.promise;
        }
        return { ok: false, reason: 'idle' };
      },
    });

    // Order A: runStop() finishes first and removes RECORDING_KEY, while lost arrives right behind it.
    const stopPromise = bg.sendAsync({ type: 'stop' });
    await captureStopSent.promise;
    captureStopDeferred.resolve({ ok: true, uploaded: true, meetingId: TEST_MEETING_ID });

    const lostPromise = bg.sendAsync({
      type: 'lost',
      reason: 'tab_closed',
      meetingId: TEST_MEETING_ID,
      title: 'Client Kickoff',
      uploaded: true,
    });

    const [stopReply] = await Promise.all([stopPromise, lostPromise]);
    expect(stopReply).toEqual({ ok: true, uploaded: true, meetingId: TEST_MEETING_ID });
    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bg.storageData[pendingScopeKey(TEST_MEETING_ID)]).toBeUndefined();
    expect(bg.storageData[LOST_KEY]).toMatchObject({
      meetingId: TEST_MEETING_ID,
      reason: 'tab_closed',
      uploaded: true,
      orgId: 'org-1',
      tokenId: 'tok-1',
      address: 'https://api.ludy.vn',
    });
    expect(bg.badgeState.text).toBe('!');
    expect(bg.getCloseDocumentCalls()).toBe(1);

    const recentKey = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-1',
      tokenId: 'tok-1',
    });
    const recentEnv = bg.storageData[RECENT_MEETINGS_KEY] as
      | { v: number; accounts: Record<string, RecentMeetingEntry[]> }
      | undefined;
    const recentItems = recentKey ? recentEnv?.accounts[recentKey] : undefined;
    expect(recentItems).toHaveLength(1);
    expect(recentItems?.[0]?.meetingId).toBe(TEST_MEETING_ID);
    expect(recentItems?.[0]?.lengthSeconds).toBeGreaterThanOrEqual(44);
  });

  it('serializes concurrent capture-stop and lost (uploaded: false), preserving LOST_KEY scoping and pendingScopeKey', async () => {
    const recording: RecordingState = {
      meetingId: TEST_MEETING_ID_2,
      title: 'Offline Retry Call',
      startedAt: Date.now() - 30_000,
      keepVideo: false,
      micMissing: false,
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    };
    const captureStopDeferred = createDeferred<{ ok: true; uploaded: boolean; meetingId: string }>();
    const captureStopSent = createDeferred<void>();

    const bg = await bootBackgroundWorker({
      storage: { [RECORDING_KEY]: recording },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') {
          captureStopSent.resolve();
          return captureStopDeferred.promise;
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const stopPromise = bg.sendAsync({ type: 'stop' });
    await captureStopSent.promise;

    // Fire lost while stop is awaiting capture-stop, then resolve capture-stop concurrently.
    const lostPromise = bg.sendAsync({
      type: 'lost',
      reason: 'tab_closed',
      meetingId: TEST_MEETING_ID_2,
      title: 'Offline Retry Call',
      uploaded: false,
    });
    captureStopDeferred.resolve({ ok: true, uploaded: false, meetingId: TEST_MEETING_ID_2 });

    const [stopReply] = await Promise.all([stopPromise, lostPromise]);
    expect(stopReply).toEqual({ ok: true, uploaded: false, meetingId: TEST_MEETING_ID_2 });
    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bg.storageData[LOST_KEY]).toMatchObject({
      meetingId: TEST_MEETING_ID_2,
      reason: 'tab_closed',
      uploaded: false,
      orgId: 'org-1',
      tokenId: 'tok-1',
      address: 'https://api.ludy.vn',
    });
    expect(bg.storageData[pendingScopeKey(TEST_MEETING_ID_2)]).toEqual({
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    });
    expect(bg.badgeState.text).toBe('!');
    expect(bg.getCloseDocumentCalls()).toBe(1);
  });

  it('clears stale RECORDING_KEY in runStop() on Chrome no-receiver error even when getContexts throws, while preserving it on non-receiver errors', async () => {
    const recording: RecordingState = {
      meetingId: TEST_MEETING_ID,
      title: 'Stale Call',
      startedAt: Date.now() - 20_000,
      keepVideo: false,
      micMissing: false,
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    };

    const bgNoReceiver = await bootBackgroundWorker({
      storage: { [RECORDING_KEY]: recording },
      getContexts: async () => {
        throw new Error('getContexts unavailable');
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const noReceiverReply = await bgNoReceiver.sendAsync({ type: 'stop' });
    expect(noReceiverReply).toEqual({ ok: false, reason: 'idle' });
    expect(bgNoReceiver.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bgNoReceiver.badgeState.text).toBe('');

    // Negative control: non-receiver error with unknown offscreen state keeps RECORDING_KEY intact.
    const bgOtherError = await bootBackgroundWorker({
      storage: { [RECORDING_KEY]: recording },
      getContexts: async () => {
        throw new Error('getContexts unavailable');
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') {
          throw new Error('Transient transport failure');
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const otherErrorReply = await bgOtherError.sendAsync({ type: 'stop' });
    expect(otherErrorReply).toEqual({ ok: false, reason: 'error' });
    expect(bgOtherError.storageData[RECORDING_KEY]).toMatchObject({ meetingId: TEST_MEETING_ID });
  });

  it('never leaks an unrelated in-flight start org/token scope onto a duplicate lost event for an already-stopped meeting', async () => {
    const captureStartSent = createDeferred<void>();
    const startReplyDeferred = createDeferred<{ ok: true; meetingId: string; startedAt: number; micMissing: boolean }>();

    const bg = await bootBackgroundWorker({
      getContexts: async () => [],
      fetchMock: makeFetchOk(),
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          captureStartSent.resolve();
          return startReplyDeferred.promise;
        }
        return { ok: false, reason: 'idle' };
      },
    });

    // First, an old recording (without org scope) was already lost/stopped.
    await bg.sendAsync({
      type: 'lost',
      reason: 'unknown',
      meetingId: TEST_MEETING_ID,
      title: 'Old Unscoped Call',
      uploaded: false,
    });
    expect(bg.storageData[pendingScopeKey(TEST_MEETING_ID)]).toBeUndefined();

    // Now a new recording starts for org-1 / tok-1.
    const startPromise = bg.sendAsync(makeStartRequest('stream-org1-new'));
    await captureStartSent.promise;

    // Duplicate late lost arrives for the old already-stopped meeting while the new start is in flight.
    await bg.sendAsync({
      type: 'lost',
      reason: 'unknown',
      meetingId: TEST_MEETING_ID,
      title: 'Old Unscoped Call',
      uploaded: false,
    });

    // Must NOT stamp org-1 / tok-1 onto the unrelated old meeting's LOST_KEY or pendingScopeKey.
    expect(bg.storageData[pendingScopeKey(TEST_MEETING_ID)]).toBeUndefined();
    expect((bg.storageData[LOST_KEY] as { orgId?: string; tokenId?: string } | undefined)?.orgId).toBeUndefined();
    expect((bg.storageData[LOST_KEY] as { orgId?: string; tokenId?: string } | undefined)?.tokenId).toBeUndefined();

    // New start completes cleanly for TEST_MEETING_ID_2.
    startReplyDeferred.resolve({
      ok: true,
      meetingId: TEST_MEETING_ID_2,
      startedAt: 1_700_000_000_000,
      micMissing: false,
    });
    expect(await startPromise).toMatchObject({ ok: true, meetingId: TEST_MEETING_ID_2 });
    expect(bg.storageData[RECORDING_KEY]).toMatchObject({ meetingId: TEST_MEETING_ID_2, orgId: 'org-1', tokenId: 'tok-1' });
  });
});
