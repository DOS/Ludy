// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for MV3 background worker tenancy and runtime hardening (#10822):
// 1. start() verifies me.features.meetings + me.scopes and aborts on mid-flight sign-out, org switch, token rotation, feature off, or server switch.
// 2. Prototype-safe Object.hasOwn lookups on state.accounts block 'constructor'/'toString' fail-open in recent meetings and start().
// 3. safeRespond() absorbs disconnected MV3 popup callbacks without unhandled rejections, and readStorageProp() handles null/non-plain storage bags.
// 4. readStoredRecording() requires plain own properties, rejects invisible/control meetingId, scrubs+NFC titles, and normalizes -0; storage.onChanged uses Object.hasOwn and wipes live notes on server URL switch.
// 5. chrome.action badge calls are isolated against transient rejections and elapsedMs is validated before formatClock.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_NOTES_SESSION_KEY, type LiveNoteSessionStore } from '../src/live-notes-session.ts';
import { LOST_KEY, pendingScopeKey, RECORDING_KEY, type RecordingState } from '../src/messages.ts';
import { RECENT_MEETINGS_KEY, recentMeetingsAccountKey, type RecentMeetingEntry } from '../src/recent-meetings.ts';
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

const MEETING_ID_1 = '10822000-0000-4000-8000-000000000001';
const MEETING_ID_2 = '10822000-0000-4000-8000-000000000002';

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

function makeStartRequest(streamId = 'stream-10822') {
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
        elapsedSeconds: 18,
        stamp: '[00:18]',
        text: 'Private tenant live note',
        isBookmark: false,
        savedAt: '2026-12-20T09:00:00.000Z',
      },
    ],
  };
}

function makeMeResponse(overrides?: {
  tokenId?: string;
  orgId?: string;
  scopes?: string[];
  features?: Record<string, boolean>;
  status?: number;
}): Response {
  const status = overrides?.status ?? 200;
  if (status !== 200) {
    return new Response(JSON.stringify({ code: 'UNAUTHORIZED', message: 'Revoked' }), { status });
  }
  return new Response(
    JSON.stringify({
      tokenId: overrides?.tokenId ?? 'tok-1',
      orgId: overrides?.orgId ?? 'org-1',
      scopes: overrides?.scopes ?? ['meetings'],
      expiresAt: '2027-01-01T00:00:00Z',
      features: overrides?.features ?? { meetings: true },
    }),
    { status: 200 },
  );
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function bootBackground(opts: {
  storage?: Record<string, unknown>;
  sessionStorage?: Record<string, unknown>;
  getContexts?: () => Promise<Array<Record<string, unknown>>>;
  sendMessage?: (msg: { target?: string; type?: string }) => Promise<unknown>;
  onStorageGet?: (keys: string | string[], fallback: () => Promise<Record<string, unknown>>) => Promise<unknown>;
  onStorageSet?: (items: Record<string, unknown>, fallback: () => Promise<void>) => Promise<void>;
  onSetBadgeText?: (details: { text: string }) => Promise<void> | void;
  onSetBadgeBackgroundColor?: (details: { color: string }) => Promise<void> | void;
  onSetTitle?: (details: { title: string }) => Promise<void> | void;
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
  const sentMessages: Array<{ target?: string; type?: string }> = [];
  const badgeState = { text: '', color: '', title: 'Ludy' };
  let closeDocumentCalls = 0;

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
        if (opts.onSetBadgeText) {
          await opts.onSetBadgeText(details);
        }
        badgeState.text = details.text;
      },
      setBadgeBackgroundColor: async (details: { color: string }) => {
        if (opts.onSetBadgeBackgroundColor) {
          await opts.onSetBadgeBackgroundColor(details);
        }
        badgeState.color = details.color;
      },
      setTitle: async (details: { title: string }) => {
        if (opts.onSetTitle) {
          await opts.onSetTitle(details);
        }
        badgeState.title = details.title;
      },
    },
    runtime: {
      id: 'ext-bg-10822',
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
  await settle();
  expect(msgListeners).toHaveLength(1);
  const listener = msgListeners[0]!;

  return {
    storageData,
    sessionData,
    sentMessages,
    badgeState,
    listener,
    getCloseDocumentCalls: () => closeDocumentCalls,
    sendAsync: (msg: unknown) =>
      new Promise<unknown>((resolve) => {
        const handled = listener(msg, { id: 'ext-bg-10822' }, resolve);
        expect(handled).toBe(true);
      }),
    fireStorageChanged: async (
      changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
      areaName = 'local',
    ) => {
      for (const fn of storageChangedListeners) fn(changes, areaName);
      await settle();
    },
  };
}

describe('background worker tenancy and runtime hardening (#10822)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('refuses start() and closes offscreen when org disabled meetings feature or token lacks meetings scope', async () => {
    for (const variant of [
      { label: 'feature disabled', me: makeMeResponse({ features: { meetings: false } }), expected: 'setup' },
      { label: 'feature missing', me: makeMeResponse({ features: { notes: true } }), expected: 'setup' },
      { label: 'scope missing', me: makeMeResponse({ scopes: ['notes'], features: { meetings: true } }), expected: 'setup' },
      { label: 'revoked 401', me: makeMeResponse({ status: 401 }), expected: 'signedOut' },
    ]) {
      const bg = await bootBackground({
        getContexts: async () => [],
        fetchMock: async (url) => {
          if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
          if (url.endsWith('/api/extension/me')) return variant.me.clone();
          return new Response('{}', { status: 404 });
        },
        sendMessage: async (msg) => {
          if (msg.type === 'capture-start') {
            return { ok: true, meetingId: MEETING_ID_1, startedAt: 1_700_000_000_000, micMissing: false };
          }
          return { ok: false, reason: 'idle' };
        },
      });

      const reply = await bg.sendAsync(makeStartRequest(`stream-${variant.label.replace(/\s+/g, '-')}`));
      expect(reply).toEqual({ ok: false, reason: variant.expected });
      expect(bg.getCloseDocumentCalls()).toBe(1);
      expect(bg.sentMessages.filter((m) => m.type === 'capture-start')).toEqual([]);
      expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    }
  });

  it('aborts start() and closes offscreen when account signs out, switches org, rotates token, disables meetings, or switches server mid-flight', async () => {
    const scenarios: Array<{
      name: string;
      initialState?: State;
      mutateDuringMe: (storageData: Record<string, unknown>) => void;
    }> = [
      {
        name: 'mid-flight sign-out',
        mutateDuringMe: (storageData) => {
          storageData['ludy-extension-state'] = withoutAccount(makeSignedInState(), 'org-1');
        },
      },
      {
        name: 'mid-flight org switch',
        initialState: makeTwoOrgState('org-1'),
        mutateDuringMe: (storageData) => {
          storageData['ludy-extension-state'] = makeTwoOrgState('org-2');
        },
      },
      {
        name: 'mid-flight same-org token rotation',
        mutateDuringMe: (storageData) => {
          storageData['ludy-extension-state'] = makeSignedInState({
            accounts: {
              'org-1': {
                orgId: 'org-1',
                orgSlug: 'dos',
                token: 'crx_rotated_other_member',
                tokenId: 'tok-99',
                expiresAt: '2027-01-01T00:00:00.000Z',
              },
            },
          });
        },
      },
      {
        name: 'mid-flight meetings toggle off',
        mutateDuringMe: (storageData) => {
          storageData['ludy-extension-state'] = makeSignedInState({ enabled: { meetings: false } });
        },
      },
      {
        name: 'mid-flight server URL switch',
        mutateDuringMe: (storageData) => {
          storageData['ludy-extension-state'] = makeSignedInState({
            appAddress: 'https://staging.ludy.vn',
            apiAddress: 'https://api.staging.ludy.vn',
          });
        },
      },
    ];

    for (const scenario of scenarios) {
      const meEntered = createDeferred<void>();
      const releaseMe = createDeferred<Response>();

      const bg = await bootBackground({
        storage: { 'ludy-extension-state': scenario.initialState ?? makeSignedInState() },
        getContexts: async () => [],
        fetchMock: async (url) => {
          if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
          if (url.endsWith('/api/extension/me')) {
            meEntered.resolve();
            return releaseMe.promise;
          }
          return new Response('{}', { status: 404 });
        },
        sendMessage: async (msg) => {
          if (msg.type === 'capture-start') {
            return { ok: true, meetingId: MEETING_ID_1, startedAt: 1_700_000_000_000, micMissing: false };
          }
          return { ok: false, reason: 'idle' };
        },
      });

      const startPromise = bg.sendAsync(makeStartRequest(`stream-${scenario.name.replace(/\s+/g, '-')}`));
      await meEntered.promise;
      scenario.mutateDuringMe(bg.storageData);
      releaseMe.resolve(makeMeResponse());

      const reply = await startPromise;
      expect(reply).toEqual({ ok: false, reason: 'signedOut' });
      expect(bg.getCloseDocumentCalls()).toBe(1);
      expect(bg.sentMessages.filter((m) => m.type === 'capture-start')).toEqual([]);
      expect(bg.storageData[RECORDING_KEY]).toBeUndefined();
    }

    // Post-me state storage failure fails closed with 'setup' and closes offscreen.
    let stateGetCount = 0;
    const bgStateReadFail = await bootBackground({
      getContexts: async () => [],
      fetchMock: async (url) => {
        if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
        if (url.endsWith('/api/extension/me')) return makeMeResponse();
        return new Response('{}', { status: 404 });
      },
      onStorageGet: async (keys, fallback) => {
        if (keys === 'ludy-extension-state') {
          stateGetCount += 1;
          if (stateGetCount >= 2) throw new Error('storage unavailable after me');
        }
        return fallback();
      },
    });
    expect(await bgStateReadFail.sendAsync(makeStartRequest('stream-post-me-fail'))).toEqual({ ok: false, reason: 'setup' });
    expect(bgStateReadFail.getCloseDocumentCalls()).toBe(1);
    expect(bgStateReadFail.sentMessages.filter((m) => m.type === 'capture-start')).toEqual([]);
  });

  it('blocks prototype-lookup fail-open in state.accounts for forged orgId keys like constructor and toString', async () => {
    for (const forgedOrgId of ['constructor', 'toString', 'valueOf', '__proto__']) {
      const bg = await bootBackground({
        storage: {
          'ludy-extension-state': withoutAccount(makeSignedInState(), 'org-1'),
          [RECORDING_KEY]: makeRecording(MEETING_ID_1, { orgId: forgedOrgId, tokenId: 'tok-forged' }),
          [pendingScopeKey(MEETING_ID_1)]: {
            orgId: forgedOrgId,
            address: 'https://api.ludy.vn',
            tokenId: 'tok-forged',
          },
        },
        sendMessage: async (msg) => {
          if (msg.type === 'capture-stop') {
            return { ok: true, uploaded: true, meetingId: MEETING_ID_1 };
          }
          return { ok: false, reason: 'idle' };
        },
      });

      const stopReply = await bg.sendAsync({ type: 'stop' });
      expect(stopReply).toEqual({ ok: true, uploaded: true, meetingId: MEETING_ID_1 });
      expect(bg.storageData[RECENT_MEETINGS_KEY]).toBeUndefined();
    }

    // Positive control: a real signed-in org records its uploaded recent meeting.
    const bgValid = await bootBackground({
      storage: {
        [RECORDING_KEY]: makeRecording(MEETING_ID_2, { orgId: 'org-1', tokenId: 'tok-1' }),
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-stop') {
          return { ok: true, uploaded: true, meetingId: MEETING_ID_2 };
        }
        return { ok: false, reason: 'idle' };
      },
    });
    expect(await bgValid.sendAsync({ type: 'stop' })).toEqual({ ok: true, uploaded: true, meetingId: MEETING_ID_2 });
    const recentKey = recentMeetingsAccountKey({
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-1',
      tokenId: 'tok-1',
    });
    const recentEnv = bgValid.storageData[RECENT_MEETINGS_KEY] as
      | { accounts: Record<string, RecentMeetingEntry[]> }
      | undefined;
    expect(recentKey).toBeTruthy();
    expect(recentEnv?.accounts[recentKey!]?.[0]?.meetingId).toBe(MEETING_ID_2);
  });

  it('absorbs throwing popup respond() callbacks without unhandled rejections and survives null/non-plain storage bags', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const bg = await bootBackground({
        storage: { [RECORDING_KEY]: makeRecording(MEETING_ID_1) },
        fetchMock: async (url) => {
          if (url.endsWith('/api/config')) return new Response(JSON.stringify({ uploads: 'direct' }), { status: 200 });
          if (url.endsWith('/api/extension/me')) return makeMeResponse();
          return new Response('{}', { status: 404 });
        },
        sendMessage: async (msg) => {
          if (msg.type === 'capture-pause') return { ok: true, paused: true, elapsedMs: 4_000 };
          if (msg.type === 'capture-resume') return { ok: true, paused: false, elapsedMs: 4_000, resumedAt: Date.now() };
          if (msg.type === 'capture-stop') return { ok: true, uploaded: false, meetingId: MEETING_ID_1 };
          return { ok: false, reason: 'idle' };
        },
      });

      const throwingRespond = () => {
        throw new Error('The message port closed before a response was received.');
      };

      // Invalid synchronous start reply, async pause/resume/stop/lost, and async start with disconnected popup callback.
      expect(() => bg.listener({ type: 'start', title: 'Missing fields' }, { id: 'ext-bg-10822' }, throwingRespond)).not.toThrow();
      expect(bg.listener({ type: 'pause' }, { id: 'ext-bg-10822' }, throwingRespond)).toBe(true);
      expect(bg.listener({ type: 'resume' }, { id: 'ext-bg-10822' }, throwingRespond)).toBe(true);
      expect(bg.listener({ type: 'stop' }, { id: 'ext-bg-10822' }, throwingRespond)).toBe(true);
      expect(
        bg.listener(
          { type: 'lost', reason: 'tab_closed', meetingId: MEETING_ID_1, title: 'Weekly Sync', uploaded: false },
          { id: 'ext-bg-10822' },
          throwingRespond,
        ),
      ).toBe(true);
      await settle();

      expect(bg.listener(makeStartRequest('stream-disconnected-popup'), { id: 'ext-bg-10822' }, throwingRespond)).toBe(true);
      await settle();
      expect(unhandled).toEqual([]);

      // Null, undefined, and inherited-prototype storage bags must not crash background handlers.
      for (const badBag of [
        null,
        undefined,
        ['array-bag'],
        Object.create({ [RECORDING_KEY]: makeRecording(MEETING_ID_1) }),
      ]) {
        const bgBadStorage = await bootBackground({
          onStorageGet: async () => badBag,
        });
        expect(await bgBadStorage.sendAsync({ type: 'pause' })).toEqual({ ok: false, reason: 'idle' });
        bgBadStorage.listener({ type: 'tick', elapsedMs: 1_000 }, { id: 'ext-bg-10822' }, () => undefined);
        await settle();
        expect(await bgBadStorage.sendAsync(makeStartRequest('stream-bad-bag'))).toEqual({ ok: false, reason: 'signedOut' });
      }
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('hardens readStoredRecording (plain own props, invisible meetingId, title scrub+NFC, -0) and wipes session live notes on server URL switch', async () => {
    // 1. Reject invisible-only / control / bidi / lone-surrogate meetingId and inherited-prototype recording objects.
    const inheritedRec = Object.create(makeRecording(MEETING_ID_1)) as Record<string, unknown>;
    for (const invalidRec of [
      inheritedRec,
      { ...makeRecording(MEETING_ID_1), meetingId: '\u200B\u200C\uFEFF' },
      { ...makeRecording(MEETING_ID_1), meetingId: '\u0007' },
      { ...makeRecording(MEETING_ID_1), meetingId: `mtg-\u202E-spoof` },
      { ...makeRecording(MEETING_ID_1), meetingId: '\uD800' },
    ]) {
      const bg = await bootBackground({
        storage: { [RECORDING_KEY]: invalidRec },
      });
      expect(await bg.sendAsync({ type: 'pause' })).toEqual({ ok: false, reason: 'idle' });
    }

    // 2. Scrub control/format/lone-surrogate chars + NFC normalize title, and normalize -0 on startedAt/elapsedMs/resumedAt.
    const bgNormalize = await bootBackground({
      storage: {
        [RECORDING_KEY]: {
          meetingId: MEETING_ID_1,
          title: 'Ho\u0323p\u200B\u200D\u0007\uD800 Team',
          startedAt: -0,
          elapsedMs: -0,
          resumedAt: -0,
          keepVideo: false,
          micMissing: false,
          orgId: 'org-1',
          address: 'https://api.ludy.vn',
          tokenId: 'tok-1',
        },
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-resume') {
          return { ok: true, paused: false, elapsedMs: -0, resumedAt: -0 };
        }
        return { ok: false, reason: 'idle' };
      },
    });

    expect(await bgNormalize.sendAsync({ type: 'resume' })).toEqual({ ok: true, paused: false, elapsedMs: -0, resumedAt: -0 });
    const persisted = bgNormalize.storageData[RECORDING_KEY] as RecordingState;
    expect(persisted.title).toBe('Họp Team');
    expect(Object.is(persisted.startedAt, 0)).toBe(true);
    expect(Object.is(persisted.elapsedMs, 0)).toBe(true);
    expect(Object.is(persisted.resumedAt, 0)).toBe(true);

    // 3. storage.onChanged ignores inherited prototype keys and wipes session live notes on apiAddress/appAddress switches.
    const cloudState = makeSignedInState();
    const stagingApiState = makeSignedInState({ apiAddress: 'https://api.staging.ludy.vn' });
    const stagingAppState = makeSignedInState({ appAddress: 'https://staging.ludy.vn' });
    const signedOutState = withoutAccount(cloudState, 'org-1');

    const bgEvents = await bootBackground({
      storage: { 'ludy-extension-state': cloudState },
      sessionStorage: { [LIVE_NOTES_SESSION_KEY]: makeSessionNotes(MEETING_ID_1) },
    });

    const protoChanges = Object.create({
      'ludy-extension-state': { oldValue: cloudState, newValue: signedOutState },
      [RECORDING_KEY]: { oldValue: makeRecording(MEETING_ID_1), newValue: undefined },
    }) as Record<string, { oldValue?: unknown; newValue?: unknown }>;
    await bgEvents.fireStorageChanged(protoChanges, 'local');
    expect(bgEvents.sessionData[LIVE_NOTES_SESSION_KEY]).toBeDefined();

    // Switching apiAddress clears live notes.
    await bgEvents.fireStorageChanged({ 'ludy-extension-state': { oldValue: cloudState, newValue: stagingApiState } }, 'local');
    expect(bgEvents.sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();

    // Switching appAddress clears live notes.
    bgEvents.sessionData[LIVE_NOTES_SESSION_KEY] = makeSessionNotes(MEETING_ID_1);
    await bgEvents.fireStorageChanged({ 'ludy-extension-state': { oldValue: cloudState, newValue: stagingAppState } }, 'local');
    expect(bgEvents.sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();

    // Switching back from staging apiAddress to Cloud also clears live notes.
    bgEvents.sessionData[LIVE_NOTES_SESSION_KEY] = makeSessionNotes(MEETING_ID_1);
    await bgEvents.fireStorageChanged({ 'ludy-extension-state': { oldValue: stagingApiState, newValue: cloudState } }, 'local');
    expect(bgEvents.sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
  });

  it('isolates chrome.action badge failures so title/color still update and guards non-finite/negative elapsedMs', async () => {
    // 1. Failing setBadgeText in pause and lost still updates badge background color and title.
    const bgBadgeIsolation = await bootBackground({
      storage: {
        [RECORDING_KEY]: makeRecording(MEETING_ID_1, {
          startedAt: 1_700_000_000_000,
          elapsedMs: 15_000,
          paused: true,
        }),
      },
      onSetBadgeText: async () => {
        throw new Error('transient setBadgeText failure');
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') {
          return { ok: true, paused: true, elapsedMs: Number.NaN };
        }
        return { ok: false, reason: 'idle' };
      },
    });

    const pauseRes = await bgBadgeIsolation.sendAsync({ type: 'pause' });
    expect(pauseRes).toEqual({ ok: true, paused: true, elapsedMs: Number.NaN });
    expect(bgBadgeIsolation.badgeState.color).toBe('#d97706');
    expect(bgBadgeIsolation.badgeState.title).toBe(`${VIETNAMESE.pausedTitle} (00:15)`);
    expect(bgBadgeIsolation.badgeState.title).not.toContain('NaN');
    expect((bgBadgeIsolation.storageData[RECORDING_KEY] as RecordingState).elapsedMs).toBe(15_000);

    // Negative elapsedMs also falls back cleanly instead of producing a negative clock string.
    const bgNegativeElapsed = await bootBackground({
      storage: {
        [RECORDING_KEY]: makeRecording(MEETING_ID_2, {
          startedAt: 1_700_000_000_000,
          elapsedMs: 9_000,
          paused: true,
        }),
      },
      onSetBadgeBackgroundColor: async () => {
        throw new Error('transient setBadgeBackgroundColor failure');
      },
      sendMessage: async (msg) => {
        if (msg.type === 'capture-pause') {
          return { ok: true, paused: true, elapsedMs: -5_000 };
        }
        return { ok: false, reason: 'idle' };
      },
    });

    await bgNegativeElapsed.sendAsync({ type: 'pause' });
    expect(bgNegativeElapsed.badgeState.text).toBe('||');
    expect(bgNegativeElapsed.badgeState.title).toBe(`${VIETNAMESE.pausedTitle} (00:09)`);

    // applyLostBadge still updates title even when setBadgeText and setBadgeBackgroundColor reject.
    const bgLostIsolation = await bootBackground({
      storage: { [RECORDING_KEY]: makeRecording(MEETING_ID_1) },
      onSetBadgeText: async () => {
        throw new Error('setBadgeText failed');
      },
      onSetBadgeBackgroundColor: async () => {
        throw new Error('setBadgeBackgroundColor failed');
      },
    });

    expect(
      await bgLostIsolation.sendAsync({
        type: 'lost',
        reason: 'tab_closed',
        meetingId: MEETING_ID_1,
        title: 'Weekly Sync',
        uploaded: false,
      }),
    ).toEqual({ ok: true });
    expect(bgLostIsolation.storageData[LOST_KEY]).toMatchObject({ meetingId: MEETING_ID_1, reason: 'tab_closed' });
    expect(bgLostIsolation.badgeState.title).toBe(VIETNAMESE.lostTitle);
  });
});
