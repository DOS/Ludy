// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for MV3 background worker hardening (#10220):
// 1. Null/primitive/array runtime.onMessage payloads never crash the service worker.
// 2. Signed-out tabs never show the green active-meeting badge.
// 3. storage.onChanged clears chrome.storage.session live notes on sign-out, org switch, or RECORDING_KEY removal.
// 4. Corrupted RECORDING_KEY values and transient storage/permission/session failures recover safely.
// 5. runPauseToggle idle cleanup serializes through serializeMeetingTerminal without wiping another recording or double-closing offscreen.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_NOTES_SESSION_KEY, type LiveNoteSessionStore } from '../src/live-notes-session.ts';
import { LOST_KEY, RECORDING_KEY, type RecordingState } from '../src/messages.ts';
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

const MEETING_ID_1 = '10220000-0000-4000-8000-000000000001';
const MEETING_ID_2 = '10220000-0000-4000-8000-000000000002';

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

function makeStartRequest(streamId = 'stream-10220') {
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
        elapsedSeconds: 42,
        stamp: '[00:42]',
        text: 'Secret org-1 note',
        isBookmark: false,
        savedAt: '2026-12-19T07:00:00.000Z',
      },
    ],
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

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function bootBackground(opts: {
  storage?: Record<string, unknown>;
  sessionStorage?: Record<string, unknown>;
  omitSessionArea?: boolean;
  onSessionRemove?: (key: string, fallback: () => Promise<void>) => Promise<void>;
  activeTab?: { id: number; url?: string; title?: string; active?: boolean } | null;
  onTabsQuery?: (fallback: () => Promise<Array<{ id: number; url?: string; title?: string; active?: boolean }>>) => Promise<
    Array<{ id: number; url?: string; title?: string; active?: boolean }>
  >;
  permissionsContains?: () => Promise<boolean>;
  getContexts?: () => Promise<Array<Record<string, unknown>>>;
  sendMessage?: (msg: { target?: string; type?: string }) => Promise<unknown>;
  onStorageGet?: (keys: string | string[], fallback: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>;
  onStorageSet?: (items: Record<string, unknown>, fallback: () => Promise<void>) => Promise<void>;
  onStorageRemove?: (key: string, fallback: () => Promise<void>) => Promise<void>;
  onCloseDocument?: () => void;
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
  const badgeState = { text: '', color: '', title: 'Ludy', textHistory: [] as string[] };
  let closeDocumentCalls = 0;
  let createDocumentCalls = 0;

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
  const defaultSessionRemove = async (key: string) => {
    delete sessionData[key];
  };
  const defaultTabsQuery = async () => (opts.activeTab ? [opts.activeTab] : []);

  const sessionArea = opts.omitSessionArea
    ? undefined
    : {
        get: async (key: string) => (key in sessionData ? { [key]: sessionData[key] } : {}),
        set: async (items: Record<string, unknown>) => {
          Object.assign(sessionData, items);
        },
        remove: (key: string) =>
          opts.onSessionRemove ? opts.onSessionRemove(key, () => defaultSessionRemove(key)) : defaultSessionRemove(key),
      };

  vi.stubGlobal('chrome', {
    i18n: { getUILanguage: () => 'vi' },
    permissions: {
      contains: opts.permissionsContains ?? (async () => true),
      onAdded: { addListener: () => undefined },
      onRemoved: { addListener: () => undefined },
    },
    offscreen: {
      createDocument: async () => {
        createDocumentCalls += 1;
      },
      closeDocument: async () => {
        closeDocumentCalls += 1;
        opts.onCloseDocument?.();
      },
    },
    tabs: {
      query: async () => (opts.onTabsQuery ? opts.onTabsQuery(defaultTabsQuery) : defaultTabsQuery()),
      onUpdated: { addListener: () => undefined },
      onActivated: { addListener: (fn: () => void) => tabActivatedListeners.push(fn) },
    },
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
        remove: async (key: string) =>
          opts.onStorageRemove ? opts.onStorageRemove(key, () => defaultRemove(key)) : defaultRemove(key),
      },
      ...(sessionArea ? { session: sessionArea } : {}),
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
      id: 'ext-bg-10220',
      getContexts: opts.getContexts ?? (async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }]),
      sendMessage: async (msg: { target?: string; type?: string }) => {
        if (opts.sendMessage) return opts.sendMessage(msg);
        return { ok: false, reason: 'idle' };
      },
      onMessage: {
        addListener: (fn: RuntimeListener) => msgListeners.push(fn),
      },
    },
  });

  await import('../src/background.ts');
  await settle();
  expect(msgListeners).toHaveLength(1);

  const listener = msgListeners[0]!;

  return {
    storageData,
    sessionData,
    badgeState,
    getCloseDocumentCalls: () => closeDocumentCalls,
    getCreateDocumentCalls: () => createDocumentCalls,
    dispatchRaw: (raw: unknown, sender: unknown = { id: 'ext-bg-10220' }) => {
      const respond = vi.fn();
      const result = listener(raw, sender, respond);
      return { result, respond };
    },
    sendAsync: (msg: unknown) =>
      new Promise<unknown>((resolve) => {
        const handled = listener(msg, { id: 'ext-bg-10220' }, resolve);
        expect(handled).toBe(true);
      }),
    fireStorageChanged: async (
      changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
      areaName = 'local',
    ) => {
      for (const fn of storageChangedListeners) fn(changes, areaName);
      await settle();
    },
    fireTabActivated: async () => {
      for (const fn of tabActivatedListeners) fn();
      await settle();
    },
  };
}

describe('background worker hardening (#10220)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('guards null, undefined, primitive, array, and foreign-sender messages in chrome.runtime.onMessage', async () => {
    const bg = await bootBackground();

    for (const malformed of [null, undefined, 'start', 42, true, ['stop']]) {
      const { result, respond } = bg.dispatchRaw(malformed);
      expect(result).toBeUndefined();
      expect(respond).not.toHaveBeenCalled();
    }

    const foreign = bg.dispatchRaw({ type: 'stop' }, { id: 'other-extension-id' });
    expect(foreign.result).toBeUndefined();
    expect(foreign.respond).not.toHaveBeenCalled();
  });

  it('does not show the green active-meeting badge when signed out or after sign-out during tab query', async () => {
    const signedOutState = withoutAccount(makeSignedInState(), 'org-1');
    expect(signedOutState.enabled.meetings).toBe(true);
    expect(signedOutState.activeOrg).toBeNull();

    // Booting signed out on a Google Meet tab must never display the green dot badge.
    const bgSignedOut = await bootBackground({
      storage: { 'ludy-extension-state': signedOutState },
      activeTab: { id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true },
    });
    expect(bgSignedOut.badgeState.text).toBe('');
    expect(bgSignedOut.badgeState.title).toBe('Ludy');
    expect(bgSignedOut.badgeState.textHistory).not.toContain('●');

    // Signing out on a live Google Meet tab immediately clears the green dot badge and tooltip.
    const initialSignedIn = makeSignedInState();
    const bgSignOut = await bootBackground({
      storage: { 'ludy-extension-state': initialSignedIn },
      activeTab: { id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true },
    });
    expect(bgSignOut.badgeState.text).toBe('●');
    expect(bgSignOut.badgeState.color).toBe('#16a34a');

    bgSignOut.storageData['ludy-extension-state'] = signedOutState;
    await bgSignOut.fireStorageChanged({
      'ludy-extension-state': { oldValue: initialSignedIn, newValue: signedOutState },
    });
    expect(bgSignOut.badgeState.text).toBe('');
    expect(bgSignOut.badgeState.title).toBe('Ludy');

    // TOCTOU: signing out while chrome.tabs.query is pending must still clear to '' instead of stamping '●'.
    const queryDeferred = createDeferred<Array<{ id: number; url?: string; active?: boolean }>>();
    let deferNextQuery = false;
    const bgRace = await bootBackground({
      storage: { 'ludy-extension-state': initialSignedIn },
      activeTab: { id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true },
      onTabsQuery: async (fallback) => (deferNextQuery ? queryDeferred.promise : fallback()),
    });
    expect(bgRace.badgeState.text).toBe('●');

    deferNextQuery = true;
    const activation = bgRace.fireTabActivated();
    bgRace.storageData['ludy-extension-state'] = signedOutState;
    queryDeferred.resolve([{ id: 1, url: 'https://meet.google.com/abc-defg-hij', active: true }]);
    await activation;
    expect(bgRace.badgeState.text).toBe('');
    expect(bgRace.badgeState.title).toBe('Ludy');
  });

  it('clears chrome.storage.session live notes on sign-out, org switch, and external RECORDING_KEY removal', async () => {
    const org1State = makeTwoOrgState('org-1');
    const org2State = makeTwoOrgState('org-2');
    const signedOutState = withoutAccount(makeSignedInState(), 'org-1');

    const bg = await bootBackground({
      storage: { 'ludy-extension-state': org1State },
      sessionStorage: { [LIVE_NOTES_SESSION_KEY]: makeSessionNotes(MEETING_ID_1) },
    });

    // Non-local storage events must never clear session live notes.
    await bg.fireStorageChanged({ 'ludy-extension-state': { oldValue: org1State, newValue: signedOutState } }, 'session');
    expect(bg.sessionData[LIVE_NOTES_SESSION_KEY]).toBeDefined();

    // Same-org feature change preserves session live notes.
    const sameOrgUpdated: State = { ...org1State, enabled: { ...org1State.enabled, notes: true } };
    await bg.fireStorageChanged({ 'ludy-extension-state': { oldValue: org1State, newValue: sameOrgUpdated } }, 'local');
    expect(bg.sessionData[LIVE_NOTES_SESSION_KEY]).toBeDefined();

    // Same-org token replacement (different member reconnecting in same org) clears session live notes,
    // whereas tokenId backfill on the same token preserves them.
    const sameOrgNoTokenId = makeSignedInState({
      accounts: {
        'org-1': {
          orgId: 'org-1',
          orgSlug: 'dos',
          token: 'crx_test_1',
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      },
    });
    const sameOrgBackfilled = makeSignedInState();
    await bg.fireStorageChanged(
      { 'ludy-extension-state': { oldValue: sameOrgNoTokenId, newValue: sameOrgBackfilled } },
      'local',
    );
    expect(bg.sessionData[LIVE_NOTES_SESSION_KEY]).toBeDefined();

    const sameOrgDifferentMember = makeSignedInState({
      accounts: {
        'org-1': {
          orgId: 'org-1',
          orgSlug: 'dos',
          token: 'crx_other_member',
          tokenId: 'tok-9',
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      },
    });
    await bg.fireStorageChanged(
      { 'ludy-extension-state': { oldValue: sameOrgBackfilled, newValue: sameOrgDifferentMember } },
      'local',
    );
    expect(bg.sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();

    // Org switch clears session live notes immediately even when popup is closed.
    bg.sessionData[LIVE_NOTES_SESSION_KEY] = makeSessionNotes(MEETING_ID_1);
    await bg.fireStorageChanged({ 'ludy-extension-state': { oldValue: org1State, newValue: org2State } }, 'local');
    expect(bg.sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();

    // Sign-out clears session live notes immediately.
    bg.sessionData[LIVE_NOTES_SESSION_KEY] = makeSessionNotes(MEETING_ID_1);
    await bg.fireStorageChanged({ 'ludy-extension-state': { oldValue: makeSignedInState(), newValue: signedOutState } }, 'local');
    expect(bg.sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();

    // External RECORDING_KEY removal (newValue undefined) clears session live notes.
    bg.sessionData[LIVE_NOTES_SESSION_KEY] = makeSessionNotes(MEETING_ID_1);
    await bg.fireStorageChanged({ [RECORDING_KEY]: { oldValue: makeRecording(MEETING_ID_1) } }, 'local');
    expect(bg.sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();

    // External RECORDING_KEY nullification (newValue null) clears session live notes.
    bg.sessionData[LIVE_NOTES_SESSION_KEY] = makeSessionNotes(MEETING_ID_1);
    await bg.fireStorageChanged({ [RECORDING_KEY]: { oldValue: makeRecording(MEETING_ID_1), newValue: null } }, 'local');
    expect(bg.sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
  });

  it('recovers from corrupted RECORDING_KEY, failing session storage, and failing storage/permission reads in start()', async () => {
    // 1. Corrupted RECORDING_KEY is cleared during reconcileStaleRecording when offscreen is not live
    // and start() succeeds cleanly, even when chrome.storage.session.remove throws synchronously.
    for (const corruptedValue of [
      'not-an-object',
      null,
      { meetingId: '   ', title: 'Blank ID', startedAt: 1_700_000_000_000 },
      { meetingId: MEETING_ID_1, title: 'Bad Timestamp', startedAt: Number.NaN },
      { meetingId: MEETING_ID_1, title: 'Negative Timestamp', startedAt: -1 },
      { title: 'Missing ID', startedAt: 1_700_000_000_000 },
    ]) {
      const bg = await bootBackground({
        storage: { [RECORDING_KEY]: corruptedValue },
        onSessionRemove: () => {
          throw new Error('session storage unavailable');
        },
        fetchMock: makeFetchOk(),
        sendMessage: async (msg) => {
          if (msg.type === 'capture-status') return { active: false };
          if (msg.type === 'capture-start') {
            return { ok: true, meetingId: MEETING_ID_2, startedAt: 1_700_000_001_000, micMissing: false };
          }
          return { ok: false, reason: 'idle' };
        },
      });

      // Malformed RECORDING_KEY must not crash tick or pause before reconciliation.
      bg.dispatchRaw({ type: 'tick', elapsedMs: 5_000 });
      await settle();
      expect(await bg.sendAsync({ type: 'pause' })).toEqual({ ok: false, reason: 'idle' });

      const startReply = await bg.sendAsync(makeStartRequest());
      expect(startReply).toEqual({ ok: true, meetingId: MEETING_ID_2, startedAt: 1_700_000_001_000, micMissing: false });
      expect(bg.storageData[RECORDING_KEY]).toMatchObject({ meetingId: MEETING_ID_2 });
    }

    // 1b. Corrupted RECORDING_KEY while offscreen capture IS live returns 'busy' without closing offscreen.
    const bgCorruptLive = await bootBackground({
      storage: { [RECORDING_KEY]: { meetingId: MEETING_ID_1, startedAt: 1_700_000_000_000 } },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-status') return { active: true };
        return { ok: false, reason: 'idle' };
      },
    });
    expect(await bgCorruptLive.sendAsync(makeStartRequest())).toEqual({ ok: false, reason: 'busy' });
    expect(bgCorruptLive.getCloseDocumentCalls()).toBe(0);

    // 2. removeRecordingKeyWithRetry still removes RECORDING_KEY when chrome.storage.session is missing or rejects.
    const bgNoSession = await bootBackground({
      storage: { [RECORDING_KEY]: makeRecording(MEETING_ID_1) },
      omitSessionArea: true,
      getContexts: async () => [],
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') throw new Error('Receiving end does not exist');
        return { ok: false, reason: 'idle' };
      },
    });
    expect(await bgNoSession.sendAsync({ type: 'stop' })).toEqual({ ok: false, reason: 'idle' });
    expect(bgNoSession.storageData[RECORDING_KEY]).toBeUndefined();

    // 3. markLost clears corrupted RECORDING_KEY without poisoning activeRecordings.
    const bgLostCorrupted = await bootBackground({
      storage: { [RECORDING_KEY]: { meetingId: '', title: 'Corrupt', startedAt: 123 } },
    });
    const lostReply = await bgLostCorrupted.sendAsync({
      type: 'lost',
      reason: 'tab_closed',
      meetingId: MEETING_ID_1,
      title: 'Recovered',
      uploaded: false,
    });
    expect(lostReply).toEqual({ ok: true });
    expect(bgLostCorrupted.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bgLostCorrupted.storageData[LOST_KEY]).toMatchObject({ meetingId: MEETING_ID_1, reason: 'tab_closed' });
    expect(bgLostCorrupted.badgeState.text).toBe('!');
    expect(bgLostCorrupted.badgeState.title).toBe(VIETNAMESE.lostTitle);

    // 4. Failing storage.local.get(RECORDING_KEY) in reconcileStaleRecording returns { ok: false, reason: 'setup' }.
    const bgReconcileFail = await bootBackground({
      onStorageGet: async (keys, fallback) => {
        if (keys === RECORDING_KEY) throw new Error('storage read failed');
        return fallback();
      },
    });
    expect(await bgReconcileFail.sendAsync(makeStartRequest())).toEqual({ ok: false, reason: 'setup' });
    expect(bgReconcileFail.getCreateDocumentCalls()).toBe(0);

    // 5. Failing loadState(chrome.storage.local) in start() returns { ok: false, reason: 'setup' }.
    const bgStateFail = await bootBackground({
      onStorageGet: async (keys, fallback) => {
        if (keys === 'ludy-extension-state') throw new Error('state read failed');
        return fallback();
      },
    });
    expect(await bgStateFail.sendAsync(makeStartRequest())).toEqual({ ok: false, reason: 'setup' });
    expect(bgStateFail.getCreateDocumentCalls()).toBe(0);

    // 6. Failing chrome.permissions.contains() in start() fails closed with { ok: false, reason: 'permission' }.
    const bgPermFail = await bootBackground({
      permissionsContains: async () => {
        throw new Error('permissions service unavailable');
      },
    });
    expect(await bgPermFail.sendAsync(makeStartRequest())).toEqual({ ok: false, reason: 'permission' });
    expect(bgPermFail.getCreateDocumentCalls()).toBe(0);
  });

  it('serializes runPauseToggle idle cleanup so it never wipes another recording, double-closes offscreen, or closes while stop is in flight', async () => {
    // Case A: RECORDING_KEY is replaced by MEETING_ID_2 before idle cleanup runs.
    let swapToMeeting2: (() => void) | null = null;
    const bgOther = await bootBackground({
      storage: { [RECORDING_KEY]: makeRecording(MEETING_ID_1) },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') return { ok: false, reason: 'idle' };
        if (msg.type === 'capture-status') {
          // Simulate a newer recording already owning RECORDING_KEY when cleanup runs.
          swapToMeeting2?.();
          return { active: false };
        }
        return { ok: false, reason: 'idle' };
      },
    });
    swapToMeeting2 = () => {
      bgOther.storageData[RECORDING_KEY] = makeRecording(MEETING_ID_2);
    };
    bgOther.badgeState.text = 'REC';

    const otherReply = await bgOther.sendAsync({ type: 'pause' });
    expect(otherReply).toEqual({ ok: false, reason: 'idle' });
    expect(bgOther.storageData[RECORDING_KEY]).toMatchObject({ meetingId: MEETING_ID_2 });
    expect(bgOther.badgeState.text).toBe('REC');
    expect(bgOther.getCloseDocumentCalls()).toBe(0);

    // Case B: Pause idle cleanup holds serializeMeetingTerminal when markLost arrives for the same meeting;
    // markLost queues behind pause cleanup, preserves LOST_KEY + '!' badge, and offscreen closes only once.
    const lostPauseGetEntered = createDeferred<void>();
    const releaseLostPauseGet = createDeferred<void>();
    let lostRecordingGetCount = 0;
    const bgLostRace = await bootBackground({
      storage: { [RECORDING_KEY]: makeRecording(MEETING_ID_1) },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') return { ok: false, reason: 'idle' };
        if (msg.type === 'capture-status') return { active: false };
        return { ok: false, reason: 'idle' };
      },
      onStorageGet: async (keys, fallback) => {
        if (keys === RECORDING_KEY) {
          lostRecordingGetCount += 1;
          if (lostRecordingGetCount === 2) {
            lostPauseGetEntered.resolve();
            await releaseLostPauseGet.promise;
          }
        }
        return fallback();
      },
    });

    const pauseTask = bgLostRace.sendAsync({ type: 'pause' });
    await lostPauseGetEntered.promise;
    const lostTask = bgLostRace.sendAsync({
      type: 'lost',
      reason: 'tab_closed',
      meetingId: MEETING_ID_1,
      title: 'Weekly Sync',
      uploaded: true,
    });
    releaseLostPauseGet.resolve();
    expect(await pauseTask).toEqual({ ok: false, reason: 'idle' });
    expect(await lostTask).toEqual({ ok: true });
    expect(bgLostRace.storageData[RECORDING_KEY]).toBeUndefined();
    expect(bgLostRace.storageData[LOST_KEY]).toMatchObject({ meetingId: MEETING_ID_1, reason: 'tab_closed' });
    expect(bgLostRace.badgeState.text).toBe('!');
    expect(bgLostRace.getCloseDocumentCalls()).toBe(1);

    // Case C: If stopInFlight starts while pause idle cleanup is inside serializeMeetingTerminal,
    // pause cleanup defers closing offscreen and lets runStop close it once.
    const cleanupGetEntered = createDeferred<void>();
    const releaseCleanupGet = createDeferred<void>();
    let recordingGetCount = 0;
    const timeline: string[] = [];

    const bgStopRace = await bootBackground({
      storage: { [RECORDING_KEY]: makeRecording(MEETING_ID_1) },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') return { ok: false, reason: 'idle' };
        if (msg.type === 'capture-status') return { active: false };
        return { ok: false, reason: 'idle' };
      },
      onStorageGet: async (keys, fallback) => {
        if (keys === RECORDING_KEY) {
          recordingGetCount += 1;
          // 1st get: runPauseToggle initial read; 2nd: pause cleanup; 3rd: runStop initial read; 4th: runStop terminal callback.
          if (recordingGetCount === 2) {
            cleanupGetEntered.resolve();
            await releaseCleanupGet.promise;
          } else if (recordingGetCount === 4) {
            timeline.push('stop-terminal-entered');
          }
        }
        return fallback();
      },
      onStorageRemove: async (key, fallback) => {
        if (key === RECORDING_KEY) timeline.push('pause-removed-recording');
        await fallback();
      },
      onCloseDocument: () => {
        timeline.push('close-offscreen');
      },
    });

    const pausePromise = bgStopRace.sendAsync({ type: 'pause' });
    await cleanupGetEntered.promise;

    // Trigger stop while pause idle cleanup holds the per-meeting terminal queue.
    const stopPromise = bgStopRace.sendAsync({ type: 'stop' });
    await settle();
    expect(bgStopRace.getCloseDocumentCalls()).toBe(0);

    // Release pause idle cleanup; because stopInFlight is active, pause must not close offscreen.
    releaseCleanupGet.resolve();
    expect(await pausePromise).toEqual({ ok: false, reason: 'idle' });
    expect(await stopPromise).toEqual({ ok: false, reason: 'idle' });
    expect(bgStopRace.storageData[RECORDING_KEY]).toBeUndefined();
    expect(timeline).toEqual(['pause-removed-recording', 'stop-terminal-entered', 'close-offscreen']);
    expect(bgStopRace.getCloseDocumentCalls()).toBe(1);
  });
});
