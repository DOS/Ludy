// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for MV3 background worker scope & lifecycle hardening (#11109):
// 1. STATE_KEY sign-out, org switch, server switch, token rotation, or meetings-off automatically stops active offscreen capture and cleans up state.
// 2. start() captures startStopEpoch, aborts cold-start retries on stopEpoch/stopInFlight, and re-verifies stopEpoch + active scope after sendCaptureStartToOffscreen (before and after persisting RECORDING_KEY).
// 3. LOST_KEY badge display in setBadge(null), markLost(), and suppression in refreshLiveMeetingBadge() apply only when LOST_KEY matches the active signed-in account scope.
// 4. runPauseToggle() verifies active account scope before sending capture-pause/capture-resume and before/after persisting RECORDING_KEY.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_NOTES_SESSION_KEY, type LiveNoteSessionStore } from '../src/live-notes-session.ts';
import { LOST_KEY, pendingScopeKey, RECORDING_KEY, type LostState, type RecordingState } from '../src/messages.ts';
import { withoutAccount, type State } from '../src/state.ts';
import { VIETNAMESE } from '../src/strings.ts';

type RuntimeListener = (raw: unknown, sender: unknown, respond: (res?: unknown) => void) => boolean | void;
type StorageChangedListener = (
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  areaName: string,
) => void;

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

const MEETING_ID_1 = '11109000-0000-4000-8000-000000000001';
const MEETING_ID_2 = '11109000-0000-4000-8000-000000000002';

function makeSignedInState(overrides?: Partial<State>): State {
  return {
    appAddress: 'https://app.ludy.vn',
    apiAddress: 'https://api.ludy.vn',
    activeOrg: 'org-1',
    accounts: {
      'org-1': {
        orgId: 'org-1',
        orgSlug: 'dos',
        token: 'crx_test_1',
        tokenId: 'tok-1',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    enabled: { meetings: true },
    ...overrides,
  };
}

function makeTwoOrgState(activeOrg: 'org-1' | 'org-2' = 'org-1'): State {
  return {
    appAddress: 'https://app.ludy.vn',
    apiAddress: 'https://api.ludy.vn',
    activeOrg,
    accounts: {
      'org-1': {
        orgId: 'org-1',
        orgSlug: 'dos',
        token: 'crx_test_1',
        tokenId: 'tok-1',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
      'org-2': {
        orgId: 'org-2',
        orgSlug: 'other',
        token: 'crx_test_2',
        tokenId: 'tok-2',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    enabled: { meetings: true },
  };
}

function makeRecording(meetingId = MEETING_ID_1, overrides?: Partial<RecordingState>): RecordingState {
  return {
    meetingId,
    title: 'Weekly Sync',
    startedAt: 1_700_000_000_000,
    keepVideo: false,
    micMissing: false,
    orgId: 'org-1',
    address: 'https://api.ludy.vn',
    tokenId: 'tok-1',
    ...overrides,
  };
}

function makeLost(meetingId = MEETING_ID_1, overrides?: Partial<LostState>): LostState {
  return {
    meetingId,
    title: 'Lost Call',
    reason: 'tab_closed',
    at: 1_700_000_000_000,
    uploaded: false,
    orgId: 'org-1',
    address: 'https://api.ludy.vn',
    tokenId: 'tok-1',
    ...overrides,
  };
}

function makeStartRequest(streamId = 'stream-11109') {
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

function makeSessionNotes(meetingId = MEETING_ID_1): LiveNoteSessionStore {
  return {
    meetingId,
    entries: [
      {
        elapsedSeconds: 20,
        stamp: '[00:20]',
        text: 'Private tenant live note',
        isBookmark: false,
        savedAt: '2026-12-21T09:00:00.000Z',
      },
    ],
  };
}

function makeFetchOk(tokenId = 'tok-1', orgId = 'org-1') {
  return async (url: string) => {
    if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
    if (url.endsWith('/api/extension/me')) {
      return new Response(
        JSON.stringify({
          tokenId,
          orgId,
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

async function flushMicrotasks(turns = 24): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await flushMicrotasks(24);
}

async function bootBackground(opts: {
  storage?: Record<string, unknown>;
  sessionStorage?: Record<string, unknown>;
  activeTab?: { id: number; url?: string; title?: string; active?: boolean } | null;
  omitTabs?: boolean;
  getContexts?: () => Promise<Array<Record<string, unknown>>>;
  sendMessage?: (msg: { target?: string; type?: string }) => Promise<unknown>;
  onStorageGet?: (keys: string | string[], fallback: () => Promise<Record<string, unknown>>) => Promise<unknown>;
  onStorageSet?: (items: Record<string, unknown>, fallback: () => Promise<void>) => Promise<void>;
  fetchMock?: (url: string) => Promise<Response>;
} = {}) {
  vi.resetModules();
  const storageData: Record<string, unknown> = {
    'ludy-extension-state': makeSignedInState(),
    ...opts.storage,
  };
  const sessionData: Record<string, unknown> = {
    ...opts.sessionStorage,
  };
  const msgListeners: RuntimeListener[] = [];
  const storageChangedListeners: StorageChangedListener[] = [];
  const tabActivatedListeners: Array<() => void> = [];
  const sentMessages: Array<{ target?: string; type?: string }> = [];
  const badgeState = { text: '', color: '', title: 'Ludy', textHistory: [] as string[] };
  let closeDocumentCalls = 0;
  let currentTab = opts.activeTab ?? null;

  vi.stubGlobal('navigator', { language: 'vi-VN' });
  if (opts.fetchMock) vi.stubGlobal('fetch', opts.fetchMock);

  const defaultGet = async (keys: string | string[]) => {
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter((k) => Object.hasOwn(storageData, k)).map((k) => [k, storageData[k]]));
  };
  const defaultSet = async (items: Record<string, unknown>) => {
    Object.assign(storageData, items);
  };

  vi.stubGlobal('chrome', {
    i18n: { getUILanguage: () => 'vi' },
    permissions: {
      contains: async () => true,
      onAdded: { addListener: () => undefined },
      onRemoved: { addListener: () => undefined },
    },
    offscreen: {
      createDocument: async () => undefined,
      closeDocument: async () => {
        closeDocumentCalls += 1;
      },
    },
    ...(opts.omitTabs
      ? {}
      : {
          tabs: {
            query: async () => (currentTab ? [currentTab] : []),
            onUpdated: { addListener: () => undefined },
            onActivated: { addListener: (fn: () => void) => tabActivatedListeners.push(fn) },
          },
        }),
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: { addListener: () => undefined },
    },
    storage: {
      local: {
        setAccessLevel: async () => undefined,
        get: async (keys: string | string[]) =>
          opts.onStorageGet ? opts.onStorageGet(keys, () => defaultGet(keys)) : defaultGet(keys),
        set: async (items: Record<string, unknown>) =>
          opts.onStorageSet ? opts.onStorageSet(items, () => defaultSet(items)) : defaultSet(items),
        remove: async (key: string) => {
          delete storageData[key];
        },
      },
      session: {
        get: async (key: string) => (Object.hasOwn(sessionData, key) ? { [key]: sessionData[key] } : {}),
        set: async (items: Record<string, unknown>) => {
          Object.assign(sessionData, items);
        },
        remove: async (key: string) => {
          delete sessionData[key];
        },
      },
      onChanged: {
        addListener: (fn: StorageChangedListener) => storageChangedListeners.push(fn),
      },
    },
    action: {
      setBadgeText: async (details: { text: string }) => {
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
      id: 'ext-bg-11109',
      getContexts: opts.getContexts ?? (async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }]),
      sendMessage: async (msg: { target?: string; type?: string }) => {
        sentMessages.push(msg);
        if (opts.sendMessage) return opts.sendMessage(msg);
        return { ok: false, reason: 'idle' };
      },
      onMessage: {
        addListener: (fn: RuntimeListener) => msgListeners.push(fn),
      },
    },
  });

  await import('../src/background.ts');
  await flushMicrotasks();
  expect(msgListeners).toHaveLength(1);
  const listener = msgListeners[0]!;

  return {
    storageData,
    sessionData,
    sentMessages,
    badgeState,
    listener,
    getCloseDocumentCalls: () => closeDocumentCalls,
    setActiveTab: (next: typeof currentTab) => {
      currentTab = next;
    },
    sendAsync: (msg: unknown) =>
      new Promise<unknown>((resolve) => {
        const handled = listener(msg, { id: 'ext-bg-11109' }, resolve);
        expect(handled).toBe(true);
      }),
    fireStorageChanged: async (
      changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
      areaName = 'local',
    ) => {
      for (const fn of storageChangedListeners) fn(changes, areaName);
      await flushMicrotasks();
    },
    fireTabActivated: async () => {
      for (const fn of tabActivatedListeners) fn();
      await flushMicrotasks();
    },
  };
}

describe('background worker scope and lifecycle hardening (#11109)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('automatically stops active offscreen capture on STATE_KEY sign-out, org switch, server switch, token rotation, and meetings-off while ignoring harmless same-org updates', async () => {
    const scenarios: Array<{
      name: string;
      initialState: State;
      nextState: State;
      activeTab?: { id: number; url: string; active: boolean };
      expectedBadge: string;
    }> = [
      {
        name: 'sign-out',
        initialState: makeSignedInState(),
        nextState: withoutAccount(makeSignedInState(), 'org-1'),
        activeTab: { id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true },
        expectedBadge: '',
      },
      {
        name: 'org switch',
        initialState: makeTwoOrgState('org-1'),
        nextState: makeTwoOrgState('org-2'),
        activeTab: { id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true },
        expectedBadge: '●',
      },
      {
        name: 'server switch',
        initialState: makeSignedInState(),
        nextState: makeSignedInState({
          appAddress: 'https://staging.ludy.vn',
          apiAddress: 'https://api.staging.ludy.vn',
        }),
        expectedBadge: '',
      },
      {
        name: 'same-org token rotation (new tokenId)',
        initialState: makeSignedInState(),
        nextState: makeSignedInState({
          accounts: {
            'org-1': {
              orgId: 'org-1',
              orgSlug: 'dos',
              token: 'crx_rotated_member',
              tokenId: 'tok-99',
              expiresAt: '2027-01-01T00:00:00.000Z',
            },
          },
        }),
        expectedBadge: '',
      },
      {
        name: 'same-org token rotation (token changed, tokenId omitted)',
        initialState: makeSignedInState(),
        nextState: makeSignedInState({
          accounts: {
            'org-1': {
              orgId: 'org-1',
              orgSlug: 'dos',
              token: 'crx_rotated_no_id',
              expiresAt: '2027-01-01T00:00:00.000Z',
            },
          },
        }),
        expectedBadge: '',
      },
      {
        name: 'meetings disabled',
        initialState: makeSignedInState(),
        nextState: makeSignedInState({ enabled: { meetings: false } }),
        activeTab: { id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true },
        expectedBadge: '',
      },
    ];

    for (const scenario of scenarios) {
      // Simulate post-MV3-restart state where RECORDING_KEY exists in storage while activeRecordings map is empty.
      const bg = await bootBackground({
        storage: {
          'ludy-extension-state': scenario.initialState,
          [RECORDING_KEY]: makeRecording(MEETING_ID_1),
          [pendingScopeKey(MEETING_ID_1)]: { orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' },
        },
        sessionStorage: { [LIVE_NOTES_SESSION_KEY]: makeSessionNotes(MEETING_ID_1) },
        activeTab: scenario.activeTab ?? null,
        sendMessage: async (msg) => {
          if (msg.type === 'capture-stop') {
            return { ok: true, uploaded: true, meetingId: MEETING_ID_1 };
          }
          return { ok: false, reason: 'idle' };
        },
      });
      bg.badgeState.text = 'REC';

      bg.storageData['ludy-extension-state'] = scenario.nextState;
      await bg.fireStorageChanged({
        'ludy-extension-state': { oldValue: scenario.initialState, newValue: scenario.nextState },
      });
      await settle();

      expect(bg.sentMessages.filter((m) => m.type === 'capture-stop'), scenario.name).toHaveLength(1);
      expect(bg.storageData[RECORDING_KEY], scenario.name).toBeUndefined();
      expect(bg.storageData[pendingScopeKey(MEETING_ID_1)], scenario.name).toBeUndefined();
      expect(bg.sessionData[LIVE_NOTES_SESSION_KEY], scenario.name).toBeUndefined();
      expect(bg.getCloseDocumentCalls(), scenario.name).toBe(1);
      expect(bg.badgeState.text, scenario.name).toBe(scenario.expectedBadge);
    }

    // Negative control: harmless same-org feature toggle and same-token tokenId backfill must NOT stop the recording.
    const initialNoTokenId = makeSignedInState({
      accounts: {
        'org-1': {
          orgId: 'org-1',
          orgSlug: 'dos',
          token: 'crx_test_1',
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      },
    });
    const backfilledState = makeSignedInState();
    const notesEnabledState = makeSignedInState({ enabled: { meetings: true, notes: true } });

    const bgStable = await bootBackground({
      storage: {
        'ludy-extension-state': initialNoTokenId,
        [RECORDING_KEY]: makeRecording(MEETING_ID_1),
      },
      sessionStorage: { [LIVE_NOTES_SESSION_KEY]: makeSessionNotes(MEETING_ID_1) },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') return { ok: true, uploaded: true, meetingId: MEETING_ID_1 };
        return { ok: false, reason: 'idle' };
      },
    });

    bgStable.storageData['ludy-extension-state'] = backfilledState;
    await bgStable.fireStorageChanged({
      'ludy-extension-state': { oldValue: initialNoTokenId, newValue: backfilledState },
    });
    bgStable.storageData['ludy-extension-state'] = notesEnabledState;
    await bgStable.fireStorageChanged({
      'ludy-extension-state': { oldValue: backfilledState, newValue: notesEnabledState },
    });
    await settle();

    expect(bgStable.sentMessages.filter((m) => m.type === 'capture-stop')).toEqual([]);
    expect(bgStable.storageData[RECORDING_KEY]).toMatchObject({ meetingId: MEETING_ID_1 });
    expect(bgStable.sessionData[LIVE_NOTES_SESSION_KEY]).toBeDefined();
    expect(bgStable.getCloseDocumentCalls()).toBe(0);
  });

  it('aborts cold-start capture-start retries when stop() or STATE_KEY sign-out occurs during backoff', async () => {
    // Case A: explicit stop() during cold-start backoff aborts retries immediately with reason: 'setup'.
    vi.useFakeTimers();
    let attemptsStop = 0;
    const firstAttemptEntered = createDeferred<void>();
    const bgStop = await bootBackground({
      getContexts: async () => [],
      fetchMock: makeFetchOk(),
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          attemptsStop += 1;
          firstAttemptEntered.resolve();
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const startStopPromise = bgStop.sendAsync(makeStartRequest('stream-cold-stop'));
    await firstAttemptEntered.promise;
    await flushMicrotasks();

    const stopPromise = bgStop.sendAsync({ type: 'stop' });
    await vi.advanceTimersByTimeAsync(1_600);

    expect(await startStopPromise).toEqual({ ok: false, reason: 'setup' });
    expect(await stopPromise).toEqual({ ok: false, reason: 'idle' });
    expect(attemptsStop).toBe(1);
    expect(bgStop.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bgStop.getCloseDocumentCalls()).toBe(1);
    vi.useRealTimers();

    // Case B: sign-out STATE_KEY change during cold-start backoff triggers stop() and aborts retries with reason: 'signedOut'.
    vi.useFakeTimers();
    let attemptsSignOut = 0;
    const signOutAttemptEntered = createDeferred<void>();
    const initialState = makeSignedInState();
    const signedOutState = withoutAccount(initialState, 'org-1');
    const bgSignOut = await bootBackground({
      storage: { 'ludy-extension-state': initialState },
      getContexts: async () => [],
      fetchMock: makeFetchOk(),
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          attemptsSignOut += 1;
          signOutAttemptEntered.resolve();
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const startSignOutPromise = bgSignOut.sendAsync(makeStartRequest('stream-cold-signout'));
    await signOutAttemptEntered.promise;
    await flushMicrotasks();

    bgSignOut.storageData['ludy-extension-state'] = signedOutState;
    await bgSignOut.fireStorageChanged({
      'ludy-extension-state': { oldValue: initialState, newValue: signedOutState },
    });
    await vi.advanceTimersByTimeAsync(1_600);

    expect(await startSignOutPromise).toEqual({ ok: false, reason: 'signedOut' });
    expect(attemptsSignOut).toBe(1);
    expect(bgSignOut.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bgSignOut.getCloseDocumentCalls()).toBe(1);
    vi.useRealTimers();
  });

  it('rolls back offscreen capture when scope invalidates during sendCaptureStartToOffscreen or during RECORDING_KEY persistence', async () => {
    const invalidations: Array<{
      name: string;
      initialState?: State;
      mutate: (storageData: Record<string, unknown>) => State;
      fireEvent?: boolean;
    }> = [
      {
        name: 'sign-out without onChanged',
        mutate: (s) => {
          const next = withoutAccount(makeSignedInState(), 'org-1');
          s['ludy-extension-state'] = next;
          return next;
        },
      },
      {
        name: 'sign-out with onChanged',
        fireEvent: true,
        mutate: (s) => {
          const next = withoutAccount(makeSignedInState(), 'org-1');
          s['ludy-extension-state'] = next;
          return next;
        },
      },
      {
        name: 'org switch',
        initialState: makeTwoOrgState('org-1'),
        mutate: (s) => {
          const next = makeTwoOrgState('org-2');
          s['ludy-extension-state'] = next;
          return next;
        },
      },
      {
        name: 'token rotation',
        mutate: (s) => {
          const next = makeSignedInState({
            accounts: {
              'org-1': {
                orgId: 'org-1',
                orgSlug: 'dos',
                token: 'crx_rotated',
                tokenId: 'tok-99',
                expiresAt: '2027-01-01T00:00:00.000Z',
              },
            },
          });
          s['ludy-extension-state'] = next;
          return next;
        },
      },
      {
        name: 'server switch',
        mutate: (s) => {
          const next = makeSignedInState({
            appAddress: 'https://staging.ludy.vn',
            apiAddress: 'https://api.staging.ludy.vn',
          });
          s['ludy-extension-state'] = next;
          return next;
        },
      },
    ];

    // Phase 1: Mutation occurs while sendCaptureStartToOffscreen is awaiting offscreen reply (before persisting RECORDING_KEY).
    for (const scenario of invalidations) {
      const startEntered = createDeferred<void>();
      const startReply = createDeferred<{ ok: true; meetingId: string; startedAt: number; micMissing: boolean }>();
      let recordingWritten = false;
      const initState = scenario.initialState ?? makeSignedInState();

      const bg = await bootBackground({
        storage: { 'ludy-extension-state': initState },
        getContexts: async () => [],
        fetchMock: makeFetchOk(),
        onStorageSet: async (items, fallback) => {
          if (RECORDING_KEY in items) recordingWritten = true;
          await fallback();
        },
        sendMessage: async (msg) => {
          if (msg.type === 'capture-start') {
            startEntered.resolve();
            return startReply.promise;
          }
          if (msg.type === 'capture-stop') {
            return { ok: true, uploaded: false, meetingId: MEETING_ID_1 };
          }
          return { ok: false, reason: 'idle' };
        },
      });

      const startPromise = bg.sendAsync(makeStartRequest(`stream-post-start-${scenario.name.replace(/\s+/g, '-')}`));
      await startEntered.promise;

      const nextState = scenario.mutate(bg.storageData);
      if (scenario.fireEvent) {
        await bg.fireStorageChanged({
          'ludy-extension-state': { oldValue: initState, newValue: nextState },
        });
      }

      startReply.resolve({
        ok: true,
        meetingId: MEETING_ID_1,
        startedAt: 1_700_000_000_000,
        micMissing: false,
      });

      expect(await startPromise, scenario.name).toEqual({ ok: false, reason: 'signedOut' });
      await settle();
      expect(recordingWritten, scenario.name).toBe(false);
      expect(bg.storageData[RECORDING_KEY], scenario.name).toBeUndefined();
      expect(bg.storageData[pendingScopeKey(MEETING_ID_1)], scenario.name).toBeUndefined();
      expect(bg.sentMessages.filter((m) => m.type === 'capture-stop'), scenario.name).toHaveLength(1);
      expect(bg.getCloseDocumentCalls(), scenario.name).toBe(1);
      expect(bg.badgeState.textHistory, scenario.name).not.toContain('REC');
    }

    // Phase 2: Mutation occurs while chrome.storage.local.set(RECORDING_KEY) is awaiting completion.
    const setEntered = createDeferred<void>();
    const releaseSet = createDeferred<void>();
    let intercepted = false;
    const org1State = makeTwoOrgState('org-1');
    const org2State = makeTwoOrgState('org-2');

    const bgMidPersist = await bootBackground({
      storage: { 'ludy-extension-state': org1State },
      getContexts: async () => [],
      fetchMock: makeFetchOk(),
      onStorageSet: async (items, fallback) => {
        if (RECORDING_KEY in items && !intercepted) {
          intercepted = true;
          setEntered.resolve();
          await releaseSet.promise;
        }
        await fallback();
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          return { ok: true, meetingId: MEETING_ID_2, startedAt: 1_700_000_000_000, micMissing: false };
        }
        if (msg.type === 'capture-stop') {
          return { ok: true, uploaded: false, meetingId: MEETING_ID_2 };
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const midPersistPromise = bgMidPersist.sendAsync(makeStartRequest('stream-mid-persist'));
    await setEntered.promise;
    bgMidPersist.storageData['ludy-extension-state'] = org2State;
    releaseSet.resolve();

    expect(await midPersistPromise).toEqual({ ok: false, reason: 'signedOut' });
    expect(bgMidPersist.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bgMidPersist.storageData[pendingScopeKey(MEETING_ID_2)]).toBeUndefined();
    expect(bgMidPersist.sentMessages.filter((m) => m.type === 'capture-stop')).toHaveLength(1);
    expect(bgMidPersist.getCloseDocumentCalls()).toBe(1);
    expect(bgMidPersist.badgeState.textHistory).not.toContain('REC');

    // Phase 3: Post-start state storage read error fails closed with 'setup' and rolls back capture.
    let stateReadCount = 0;
    const bgReadErr = await bootBackground({
      getContexts: async () => [],
      fetchMock: makeFetchOk(),
      onStorageGet: async (keys, fallback) => {
        if (keys === 'ludy-extension-state') {
          stateReadCount += 1;
          if (stateReadCount === 3) throw new Error('storage read failed after capture-start');
        }
        return fallback();
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-start') {
          return { ok: true, meetingId: MEETING_ID_1, startedAt: 1_700_000_000_000, micMissing: false };
        }
        if (msg.type === 'capture-stop') {
          return { ok: true, uploaded: false, meetingId: MEETING_ID_1 };
        }
        return { ok: false, reason: 'idle' };
      },
    });

    expect(await bgReadErr.sendAsync(makeStartRequest('stream-post-start-read-err'))).toEqual({ ok: false, reason: 'setup' });
    expect(bgReadErr.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bgReadErr.sentMessages.filter((m) => m.type === 'capture-stop')).toHaveLength(1);
    expect(bgReadErr.getCloseDocumentCalls()).toBe(1);
  });

  it('scopes LOST_KEY badge display and live-meeting suppression strictly to the active signed-in account', async () => {
    const org1State = makeTwoOrgState('org-1');
    const org2State = makeTwoOrgState('org-2');
    const signedOutState = withoutAccount(makeSignedInState(), 'org-1');
    const rotatedState = makeSignedInState({
      accounts: {
        'org-1': {
          orgId: 'org-1',
          orgSlug: 'dos',
          token: 'crx_other',
          tokenId: 'tok-99',
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      },
    });
    const meetingsOffState = makeSignedInState({ enabled: { meetings: false } });

    const bg = await bootBackground({
      storage: {
        'ludy-extension-state': org1State,
        [LOST_KEY]: makeLost(MEETING_ID_1),
      },
      activeTab: { id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true },
    });

    // Active org-1 / tok-1 sees amber '!' and suppresses green '●'.
    expect(bg.badgeState.text).toBe('!');
    expect(bg.badgeState.title).toBe(VIETNAMESE.lostTitle);
    await bg.fireTabActivated();
    expect(bg.badgeState.text).toBe('!');

    // Switching to org-2 clears org-1's '!' and allows org-2's green '●' badge on Google Meet.
    bg.storageData['ludy-extension-state'] = org2State;
    await bg.fireStorageChanged({ 'ludy-extension-state': { oldValue: org1State, newValue: org2State } });
    await settle();
    expect(bg.badgeState.text).toBe('●');
    expect(bg.badgeState.color).toBe('#16a34a');

    // On a non-meeting tab in org-2, badge clears completely (no org-1 '!').
    bg.setActiveTab({ id: 2, url: 'https://example.com', active: true });
    await bg.fireTabActivated();
    expect(bg.badgeState.text).toBe('');
    expect(bg.badgeState.title).toBe('Ludy');

    // Switching back to org-1 restores org-1's undismissed '!' badge.
    bg.storageData['ludy-extension-state'] = org1State;
    await bg.fireStorageChanged({ 'ludy-extension-state': { oldValue: org2State, newValue: org1State } });
    await settle();
    expect(bg.badgeState.text).toBe('!');
    expect(bg.badgeState.title).toBe(VIETNAMESE.lostTitle);

    // Signing out clears '!' even on a live Google Meet tab.
    bg.setActiveTab({ id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true });
    bg.storageData['ludy-extension-state'] = signedOutState;
    await bg.fireStorageChanged({ 'ludy-extension-state': { oldValue: org1State, newValue: signedOutState } });
    await settle();
    expect(bg.badgeState.text).toBe('');
    expect(bg.badgeState.title).toBe('Ludy');

    // Same-org token rotation does not show previous member's '!'.
    bg.storageData['ludy-extension-state'] = rotatedState;
    await bg.fireStorageChanged({ 'ludy-extension-state': { oldValue: signedOutState, newValue: rotatedState } });
    await settle();
    expect(bg.badgeState.text).toBe('●');

    // Disabling meetings clears '!' completely.
    bg.storageData['ludy-extension-state'] = meetingsOffState;
    await bg.fireStorageChanged({ 'ludy-extension-state': { oldValue: rotatedState, newValue: meetingsOffState } });
    await settle();
    expect(bg.badgeState.text).toBe('');

    // setBadge(null) during stop() must NOT show another org's LOST_KEY (tested without chrome.tabs too).
    const bgSetBadgeNull = await bootBackground({
      omitTabs: true,
      storage: {
        'ludy-extension-state': org2State,
        [LOST_KEY]: makeLost(MEETING_ID_1, { orgId: 'org-1', tokenId: 'tok-1' }),
      },
      sendMessage: async () => ({ ok: false, reason: 'idle' }),
    });
    bgSetBadgeNull.badgeState.text = '!';
    await bgSetBadgeNull.sendAsync({ type: 'stop' });
    expect(bgSetBadgeNull.badgeState.text).toBe('');
    expect(bgSetBadgeNull.badgeState.title).toBe('Ludy');

    // markLost() arriving after org switch to org-2 must NOT stamp '!' onto org-2's badge.
    const bgLostOtherOrg = await bootBackground({
      omitTabs: true,
      storage: {
        'ludy-extension-state': org2State,
        [RECORDING_KEY]: makeRecording(MEETING_ID_1, { orgId: 'org-1', tokenId: 'tok-1' }),
      },
    });
    expect(
      await bgLostOtherOrg.sendAsync({
        type: 'lost',
        reason: 'tab_closed',
        meetingId: MEETING_ID_1,
        title: 'Org 1 Call',
        uploaded: false,
      }),
    ).toEqual({ ok: true });
    expect(bgLostOtherOrg.storageData[LOST_KEY]).toMatchObject({ meetingId: MEETING_ID_1, orgId: 'org-1', tokenId: 'tok-1' });
    expect(bgLostOtherOrg.badgeState.text).toBe('');
    expect(bgLostOtherOrg.badgeState.title).toBe('Ludy');

    // Malformed LOST_KEY never sticks '!' or suppresses live meeting detection.
    const bgMalformedLost = await bootBackground({
      storage: {
        'ludy-extension-state': org1State,
        [LOST_KEY]: { bad: true },
      },
      activeTab: { id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true },
    });
    expect(bgMalformedLost.badgeState.text).toBe('●');
  });

  it('enforces active account scope in runPauseToggle() before offscreen IPC and before/after persisting RECORDING_KEY', async () => {
    const { tokenId: _omittedTokenId, ...recordingWithoutTokenId } = makeRecording(MEETING_ID_1);
    const mismatchCases: Array<{ name: string; state: State; recording: RecordingState }> = [
      {
        name: 'signed out',
        state: withoutAccount(makeSignedInState(), 'org-1'),
        recording: makeRecording(MEETING_ID_1),
      },
      {
        name: 'different active org',
        state: makeTwoOrgState('org-2'),
        recording: makeRecording(MEETING_ID_1, { orgId: 'org-1', tokenId: 'tok-1' }),
      },
      {
        name: 'different tokenId in same org',
        state: makeSignedInState({
          accounts: {
            'org-1': {
              orgId: 'org-1',
              orgSlug: 'dos',
              token: 'crx_other',
              tokenId: 'tok-2',
              expiresAt: '2027-01-01T00:00:00.000Z',
            },
          },
        }),
        recording: makeRecording(MEETING_ID_1, { orgId: 'org-1', tokenId: 'tok-1' }),
      },
      {
        name: 'account missing tokenId while recording has tokenId',
        state: makeSignedInState({
          accounts: {
            'org-1': {
              orgId: 'org-1',
              orgSlug: 'dos',
              token: 'crx_test_1',
              expiresAt: '2027-01-01T00:00:00.000Z',
            },
          },
        }),
        recording: makeRecording(MEETING_ID_1, { orgId: 'org-1', tokenId: 'tok-1' }),
      },
      {
        name: 'recording server address mismatch',
        state: makeSignedInState(),
        recording: makeRecording(MEETING_ID_1, { address: 'https://api.staging.ludy.vn' }),
      },
      {
        name: 'meetings disabled',
        state: makeSignedInState({ enabled: { meetings: false } }),
        recording: makeRecording(MEETING_ID_1),
      },
      {
        name: 'unscoped recording missing tokenId',
        state: makeSignedInState(),
        recording: recordingWithoutTokenId,
      },
    ];

    for (const tc of mismatchCases) {
      const bg = await bootBackground({
        omitTabs: true,
        storage: {
          'ludy-extension-state': tc.state,
          [RECORDING_KEY]: tc.recording,
        },
        sendMessage: async (msg) => {
          if (msg.type === 'capture-pause') return { ok: true, paused: true, elapsedMs: 5_000 };
          if (msg.type === 'capture-resume') return { ok: true, paused: false, elapsedMs: 5_000, resumedAt: Date.now() };
          return { ok: false, reason: 'idle' };
        },
      });

      expect(await bg.sendAsync({ type: 'pause' }), `${tc.name} pause`).toEqual({ ok: false, reason: 'idle' });
      expect(await bg.sendAsync({ type: 'resume' }), `${tc.name} resume`).toEqual({ ok: false, reason: 'idle' });
      expect(
        bg.sentMessages.filter((m) => m.type === 'capture-pause' || m.type === 'capture-resume'),
        tc.name,
      ).toEqual([]);
      expect((bg.storageData[RECORDING_KEY] as RecordingState).paused, tc.name).toBeUndefined();
      expect(bg.badgeState.text, tc.name).toBe('');
    }

    // Mid-IPC org switch while awaiting capture-pause reply rejects before persisting RECORDING_KEY.
    const pauseEntered = createDeferred<void>();
    const pauseReply = createDeferred<{ ok: true; paused: boolean; elapsedMs: number }>();
    let recordingSetCalled = false;

    const bgMidPause = await bootBackground({
      omitTabs: true,
      storage: {
        'ludy-extension-state': makeTwoOrgState('org-1'),
        [RECORDING_KEY]: makeRecording(MEETING_ID_1),
      },
      onStorageSet: async (items, fallback) => {
        if (RECORDING_KEY in items) recordingSetCalled = true;
        await fallback();
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') {
          pauseEntered.resolve();
          return pauseReply.promise;
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const pausePromise = bgMidPause.sendAsync({ type: 'pause' });
    await pauseEntered.promise;
    bgMidPause.storageData['ludy-extension-state'] = makeTwoOrgState('org-2');
    pauseReply.resolve({ ok: true, paused: true, elapsedMs: 12_000 });

    expect(await pausePromise).toEqual({ ok: false, reason: 'idle' });
    expect(recordingSetCalled).toBe(false);
    expect((bgMidPause.storageData[RECORDING_KEY] as RecordingState).paused).toBeUndefined();
    expect(bgMidPause.badgeState.textHistory).not.toContain('||');

    // Mid-storage.set sign-out during runPauseToggle triggers teardown and rejects without setting '||' badge.
    const pauseSetEntered = createDeferred<void>();
    const releasePauseSet = createDeferred<void>();
    const bgMidPauseSet = await bootBackground({
      omitTabs: true,
      storage: {
        'ludy-extension-state': makeSignedInState(),
        [RECORDING_KEY]: makeRecording(MEETING_ID_1),
      },
      onStorageSet: async (items, fallback) => {
        if (RECORDING_KEY in items) {
          pauseSetEntered.resolve();
          await releasePauseSet.promise;
        }
        await fallback();
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') return { ok: true, paused: true, elapsedMs: 12_000 };
        if (msg.type === 'capture-stop') return { ok: true, uploaded: false, meetingId: MEETING_ID_1 };
        return { ok: false, reason: 'idle' };
      },
    });

    const midSetPausePromise = bgMidPauseSet.sendAsync({ type: 'pause' });
    await pauseSetEntered.promise;
    bgMidPauseSet.storageData['ludy-extension-state'] = withoutAccount(makeSignedInState(), 'org-1');
    releasePauseSet.resolve();

    expect(await midSetPausePromise).toEqual({ ok: false, reason: 'idle' });
    await settle();
    expect(bgMidPauseSet.sentMessages.filter((m) => m.type === 'capture-stop')).toHaveLength(1);
    expect(bgMidPauseSet.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bgMidPauseSet.badgeState.textHistory).not.toContain('||');

    // Positive control: matching signed-in account pauses and resumes cleanly.
    const bgValid = await bootBackground({
      omitTabs: true,
      storage: {
        'ludy-extension-state': makeSignedInState(),
        [RECORDING_KEY]: makeRecording(MEETING_ID_1),
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') return { ok: true, paused: true, elapsedMs: 12_000 };
        if (msg.type === 'capture-resume') return { ok: true, paused: false, elapsedMs: 12_000, resumedAt: 1_700_000_020_000 };
        return { ok: false, reason: 'idle' };
      },
    });

    expect(await bgValid.sendAsync({ type: 'pause' })).toEqual({ ok: true, paused: true, elapsedMs: 12_000 });
    expect(bgValid.storageData[RECORDING_KEY]).toMatchObject({ paused: true, elapsedMs: 12_000 });
    expect(bgValid.badgeState.text).toBe('||');

    expect(await bgValid.sendAsync({ type: 'resume' })).toEqual({
      ok: true,
      paused: false,
      elapsedMs: 12_000,
      resumedAt: 1_700_000_020_000,
    });
    expect(bgValid.storageData[RECORDING_KEY]).toMatchObject({ paused: false, elapsedMs: 12_000, resumedAt: 1_700_000_020_000 });
    expect(bgValid.badgeState.text).toBe('REC');

    // Transient post-set STATE_KEY read failure does NOT kill a live capture.
    let transientStateReadCount = 0;
    const bgTransientRead = await bootBackground({
      omitTabs: true,
      storage: {
        'ludy-extension-state': makeSignedInState(),
        [RECORDING_KEY]: makeRecording(MEETING_ID_1),
      },
      onStorageGet: async (keys, fallback) => {
        if (keys === 'ludy-extension-state') {
          transientStateReadCount += 1;
          if (transientStateReadCount === 3) {
            throw new Error('transient storage read error');
          }
        }
        return fallback();
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') return { ok: true, paused: true, elapsedMs: 6_000 };
        return { ok: false, reason: 'idle' };
      },
    });

    expect(await bgTransientRead.sendAsync({ type: 'pause' })).toEqual({ ok: false, reason: 'error' });
    await settle();
    expect(bgTransientRead.sentMessages.filter((m) => m.type === 'capture-stop')).toEqual([]);
    expect(bgTransientRead.storageData[RECORDING_KEY]).toMatchObject({ meetingId: MEETING_ID_1, paused: true });
  });

  it('storage.onChanged org switch force-stops legacy unscoped RECORDING_KEY and transient state read failure keeps live capture', async () => {
    const { orgId: _o, address: _a, tokenId: _t, ...legacyRecording } = makeRecording(MEETING_ID_1);
    const oldState = makeTwoOrgState('org-1');
    const newState = makeTwoOrgState('org-2');
    const bg = await bootBackground({
      omitTabs: true,
      storage: {
        'ludy-extension-state': oldState,
        [RECORDING_KEY]: legacyRecording,
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') return { ok: true, uploaded: true, meetingId: MEETING_ID_1 };
        return { ok: false, reason: 'idle' };
      },
    });

    bg.storageData['ludy-extension-state'] = newState;
    await bg.fireStorageChanged({
      'ludy-extension-state': { oldValue: oldState, newValue: newState },
    });
    await settle();

    expect(bg.sentMessages.filter((m) => m.type === 'capture-stop')).toHaveLength(1);
    expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bg.getCloseDocumentCalls()).toBe(1);

    // Transient STATE_KEY read error during storage.onChanged must not terminate an active recording.
    const steadyState = makeSignedInState();
    const bgTransient = await bootBackground({
      omitTabs: true,
      storage: {
        'ludy-extension-state': steadyState,
        [RECORDING_KEY]: makeRecording(MEETING_ID_1),
      },
      onStorageGet: async (keys, fallback) => {
        if (keys === 'ludy-extension-state') {
          throw new Error('transient state read error');
        }
        return fallback();
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') return { ok: true, uploaded: true, meetingId: MEETING_ID_1 };
        return { ok: false, reason: 'idle' };
      },
    });

    await bgTransient.fireStorageChanged({
      'ludy-extension-state': { oldValue: steadyState, newValue: steadyState },
    });
    await settle();

    expect(bgTransient.sentMessages.filter((m) => m.type === 'capture-stop')).toEqual([]);
    expect(bgTransient.storageData[RECORDING_KEY]).toMatchObject({ meetingId: MEETING_ID_1 });
  });
});
