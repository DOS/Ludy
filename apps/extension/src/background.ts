// SPDX-License-Identifier: AGPL-3.0-only
// The background worker: the only code that starts a recording (the popup also reads the stored token, for its own calls
// to the configured address; the offscreen document gets it from here for one recording). It starts nothing by itself:
// a recording begins only from the popup's message after the member's click, checks the consent gate and the browser
// permissions again, and has the offscreen document capture the one tab the member clicked.
import { consentBlocker, type ConsentMethod } from './consent.ts';
import { activeAccount, readState, saveState, scopeAddressMatches, type Account, type State } from './state.ts';
import { recordRecentMeeting, recentMeetingsAccountKey } from './recent-meetings.ts';
import {
  appendSessionLiveNote,
  cleanQuickNoteText,
  clearSessionLiveNotes,
  formatMomentBookmarkPayload,
  LIVE_NOTE_ELAPSED_MAX,
  type LiveNoteQuickTagLang,
} from './live-notes-session.ts';
import {
  createLiveNoteQueue,
  LIVE_NOTE_FLUSH_BEFORE_STOP_MS,
} from './live-note-queue.ts';
import {
  buildFloatingBarConfig,
  mountFloatingBarIfPermitted,
  parseFloatingBarMessage,
  syncFloatingBarInTab,
  unmountFloatingBarFromTab,
  type FloatingBarHostApis,
} from './floating-bar.ts';
import {
  buildPreRecordPromptConfig,
  clearPreRecordPromptDismissedForTab,
  isPreRecordPromptDismissed,
  loadPreRecordPromptEnabled,
  loadPromptedTabIds,
  markPreRecordPromptDismissed,
  mountPreRecordPromptIfPermitted,
  parsePreRecordPromptMessage,
  PRE_RECORD_PROMPT_ENABLED_KEY,
  preRecordCallSessionKey,
  readPreRecordPromptEnabled,
  recordPromptedTabId,
  removePromptedTabIds,
  unmountPreRecordPromptFromTab,
  type PreRecordPromptHostApis,
} from './pre-record-prompt.ts';
import {
  isOwnSender,
  LOST_KEY,
  parseLost,
  parseStartRequest,
  parseTick,
  pendingScopeKey,
  readLost,
  readPendingScope,
  RECORDING_KEY,
  recordingElapsedMs,
  type CaptureStart,
  type LiveNoteEnqueueReply,
  type LiveNoteSyncState,
  type LostState,
  type PauseReply,
  type PendingUploadActionReply,
  type PendingUploadStatusReply,
  type RecordingScope,
  type RecordingState,
  type StartReply,
  type StartRequest,
  type StopReply,
} from './messages.ts';
import { createClient, LudyError, parseRetryAfterMs, type FetchLike } from './api.ts';
import { uploadSavedDetailed } from './capture-run.ts';
import { createPendingUploadQueue, type ActivePendingUploadScope, type PendingUploadTriggerReason } from './pending-upload-queue.ts';
import { createIndexedDbChunkStore, formatClock, type ChunkStore } from '@ludy/meeting-recorder';
import { ENGLISH, T } from './strings.ts';
import { detectActiveMeetingTab, meetingPlatformLabel } from './meeting-detect.ts';

const OFFSCREEN_PATH = 'offscreen.html';
const OFFSCREEN_REASONS = ['USER_MEDIA', 'AUDIO_PLAYBACK'];
const OFFSCREEN_JUSTIFICATION = 'Ghi âm tab họp và micro khi người dùng bấm ghi';
const OFFSCREEN_COLD_START_DELAYS_MS = [100, 200, 300, 400, 500] as const;
const STATE_KEY = 'ludy-extension-state';
const MAX_STORED_IDENTIFIER_LENGTH = 2048;
// Disallow controls (\p{Cc}), invisible/format/bidi (\p{Cf}), lone UTF-16 surrogates (\p{Cs}),
// Mongolian vowel separator, line/paragraph separators, interlinear annotations, and Unicode tags.
const CONTROL_OR_BIDI_RE = /[\p{Cc}\p{Cf}\p{Cs}\u180E\u2028\u2029\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/u;
const TITLE_DISALLOWED_NON_ZWJ_RE = /(?:[\p{Cc}\p{Cs}\u180E\u2028\u2029\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|(?!\u200D)\p{Cf})+/gu;
const NON_EMOJI_ZWJ_RE = /(?<!(?:\p{Extended_Pictographic}\uFE0F?|\p{Emoji_Modifier}))\u200D|\u200D(?!\p{Extended_Pictographic})/gu;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readStorageProp(bag: unknown, key: string): unknown {
  if (!isPlainObject(bag) || !Object.hasOwn(bag, key)) return undefined;
  return bag[key];
}

function readOwnProp(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null || Array.isArray(record) || !Object.hasOwn(record, key)) {
    return undefined;
  }
  return (record as Record<string, unknown>)[key];
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function cleanStoredIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_STORED_IDENTIFIER_LENGTH || CONTROL_OR_BIDI_RE.test(value)) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function sanitizeStoredTitle(raw: string): string {
  return raw
    .replace(TITLE_DISALLOWED_NON_ZWJ_RE, '')
    .replace(NON_EMOJI_ZWJ_RE, '')
    .normalize('NFC');
}

function readOwnAccount(accounts: unknown, orgId: string | undefined): Account | undefined {
  if (typeof orgId !== 'string' || orgId === '' || !isPlainObject(accounts) || !Object.hasOwn(accounts, orgId)) {
    return undefined;
  }
  const entry = accounts[orgId];
  if (
    !isPlainObject(entry) ||
    !Object.hasOwn(entry, 'token') ||
    typeof entry.token !== 'string' ||
    !Object.hasOwn(entry, 'orgId') ||
    entry.orgId !== orgId
  ) {
    return undefined;
  }
  return entry as unknown as Account;
}

function readActiveAccount(state: State): Account | null {
  const account = activeAccount(state);
  if (!account) return null;
  return readOwnAccount(state.accounts, account.orgId) ?? null;
}

function isMeetingsEnabled(state: State): boolean {
  return isPlainObject(state.enabled) && Object.hasOwn(state.enabled, 'meetings') && state.enabled.meetings === true;
}

interface ScopeCandidate {
  orgId?: string;
  address?: string;
  tokenId?: string;
}

function isScopeActiveInState(scope: ScopeCandidate, state: State): boolean {
  const account = readActiveAccount(state);
  if (!account || !isMeetingsEnabled(state)) return false;
  if (scope.orgId !== undefined && scope.orgId !== account.orgId) return false;
  if (scope.address !== undefined && !scopeAddressMatches(scope.address, state)) return false;
  if (scope.tokenId !== undefined && account.tokenId !== scope.tokenId) return false;
  return true;
}

function isVerifiedRecordingScopeActive(recording: RecordingState, state: State): boolean {
  if (!recording.orgId || !recording.address || !recording.tokenId) return false;
  return isScopeActiveInState(recording, state);
}

function hasActiveLostForState(rawLost: unknown, state: State): boolean {
  const lost = readLost(rawLost);
  if (!lost) return false;
  return isScopeActiveInState(lost, state);
}

function readRawStateAddresses(raw: unknown): { appAddress?: string; apiAddress?: string } {
  if (!isPlainObject(raw)) return {};
  const appAddress = readStorageProp(raw, 'appAddress');
  const apiAddress = readStorageProp(raw, 'apiAddress');
  return {
    ...(typeof appAddress === 'string' ? { appAddress } : {}),
    ...(typeof apiAddress === 'string' ? { apiAddress } : {}),
  };
}

async function loadStateSafe(): Promise<State> {
  const stored = await chrome.storage.local.get(STATE_KEY);
  return readState(readStorageProp(stored, STATE_KEY));
}

function safeRespond(respond: (response?: unknown) => void, payload: unknown): void {
  try {
    respond(payload);
  } catch {
    // Ignore disconnected IPC response callbacks during MV3 popup teardown.
  }
}

function safeBadgeCall(invoke: () => Promise<void> | undefined): Promise<void> {
  try {
    const result = invoke();
    return result ? result.catch(() => undefined) : Promise.resolve();
  } catch {
    // Isolate transient chrome.action errors so sibling badge/title updates still apply.
    return Promise.resolve();
  }
}

// Defence in depth for the bearer token (#5854): chrome.storage.local is readable from content-script contexts by default.
// The extension has no content scripts (manifest-policy.ts refuses them); this keeps it so even if one is added later or
// code is injected into an extension context. Trusted extension pages (popup, offscreen document, connected page) and this
// worker keep full access. Runs at the top level so it applies on every worker start; a failure only logs the error name
// (never storage content) and never stops the worker.
async function restrictStorageToTrustedContexts(): Promise<void> {
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch (error) {
    console.warn('[storage] setAccessLevel failed', { name: error instanceof Error ? error.name : typeof error });
  }
}
void restrictStorageToTrustedContexts();

async function closeOffscreen(): Promise<void> {
  await chrome.offscreen?.closeDocument?.().catch(() => undefined);
}

const errorMessageOf = (error: unknown): string =>
  error instanceof Error
    ? error.message
    : typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : '';

const isNoReceiverError = (error: unknown): boolean =>
  /Receiving end does not exist|Could not establish connection/i.test(errorMessageOf(error));

async function ensureOffscreen(): Promise<void> {
  if (typeof chrome.runtime.getContexts === 'function') {
    const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (open.length > 0) return;
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: [...OFFSCREEN_REASONS],
      justification: OFFSCREEN_JUSTIFICATION,
    });
    return;
  }
  const hasDoc = await chrome.runtime
    .sendMessage({ target: 'offscreen', type: 'capture-status' })
    .then((r) => Boolean(r), (err) => !isNoReceiverError(err));
  if (!hasDoc) {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: [...OFFSCREEN_REASONS],
      justification: OFFSCREEN_JUSTIFICATION,
    });
  }
}

async function sendCaptureStartToOffscreen(
  message: CaptureStart,
  shouldAbort: () => boolean,
): Promise<{ aborted: true } | { aborted: false; reply: StartReply }> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= OFFSCREEN_COLD_START_DELAYS_MS.length; attempt += 1) {
    if (shouldAbort()) return { aborted: true };
    try {
      const reply = (await chrome.runtime.sendMessage(message)) as StartReply | undefined;
      if (reply && typeof reply.ok === 'boolean') return { aborted: false, reply };
      return { aborted: false, reply: { ok: false, reason: 'setup' } };
    } catch (error) {
      if (shouldAbort()) return { aborted: true };
      if (!isNoReceiverError(error) || attempt === OFFSCREEN_COLD_START_DELAYS_MS.length) {
        throw error;
      }
      lastError = error;
      await new Promise<void>((resolve) => setTimeout(resolve, OFFSCREEN_COLD_START_DELAYS_MS[attempt]));
      if (shouldAbort()) return { aborted: true };
    }
  }
  throw lastError;
}

let badgeGeneration = 0;
let liveRefreshSeq = 0;
let stateChangeSeq = 0;
let startSeq = 0;
let stopEpoch = 0;
let activeStopEpoch: number | null = null;
let abortedStartStopEpoch = -1;
let pendingStopHandoffRecording: RecordingState | null = null;
const MAX_TRACKED_RECORDING_IDS = 32;
const stoppedRecordingIds = new Set<string>();
const closedOffscreenIds = new Set<string>();
const recordedRecentMeetingIds = new Set<string>();
const uploadedRecordingIds = new Set<string>();
const pendingStartScopes = new Map<string, RecordingScope>();
const activeRecordings = new Map<string, RecordingState>();
const terminalQueues = new Map<string, Promise<void>>();
let inFlightStartScope: RecordingScope | null = null;
let activeRecordingTabId: number | null = null;
let floatingBarMountGen = 0;
let preRecordPromptGen = 0;
let preRecordSyncSeq = 0;
let preRecordMountSeq = 0;
const promptedTabIds = new Set<number>();
const promptTitleSkipCallKeys = new Map<number, string>();
const preRecordTabGens = new Map<number, number>();
const preRecordDismissedFallback = new Set<string>();
const preRecordSyncQueues = new Map<number, Promise<void>>();
const START_NETWORK_TIMEOUT_MS = 3_000;

function extensionLang(): LiveNoteQuickTagLang {
  return T === ENGLISH ? 'en' : 'vi';
}

function floatingBarApis(): FloatingBarHostApis {
  return {
    permissions: chrome.permissions,
    scripting: chrome.scripting,
    tabs: chrome.tabs,
  };
}

function preRecordPromptApis(): PreRecordPromptHostApis {
  return {
    permissions: chrome.permissions,
    scripting: chrome.scripting,
    tabs: chrome.tabs,
  };
}

function serializePreRecordSyncForTab(tabId: number, work: () => Promise<void>): Promise<void> {
  const prev = preRecordSyncQueues.get(tabId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(work);
  preRecordSyncQueues.set(tabId, next);
  return next.finally(() => {
    if (preRecordSyncQueues.get(tabId) === next) {
      preRecordSyncQueues.delete(tabId);
    }
  });
}

async function unmountPreRecordPrompts(tabIdOverride?: number, forceTabId = false): Promise<void> {
  const override = validTabId(tabIdOverride);
  const targets = new Set<number>();
  if (override !== undefined) {
    preRecordTabGens.set(override, (preRecordTabGens.get(override) ?? 0) + 1);
    promptTitleSkipCallKeys.delete(override);
    const persisted = await loadPromptedTabIds(chrome.storage?.session, promptedTabIds);
    if (forceTabId || promptedTabIds.has(override) || persisted.includes(override)) {
      targets.add(override);
    }
    await removePromptedTabIds(chrome.storage?.session, [override], promptedTabIds);
  } else {
    preRecordPromptGen += 1;
    promptTitleSkipCallKeys.clear();
    const allIds = await loadPromptedTabIds(chrome.storage?.session, promptedTabIds);
    for (const id of allIds) targets.add(id);
    await removePromptedTabIds(chrome.storage?.session, undefined, promptedTabIds);
  }
  if (targets.size === 0) return;
  const apis = preRecordPromptApis();
  await Promise.all([...targets].map((id) => unmountPreRecordPromptFromTab(id, apis).catch(() => undefined)));
}

function syncPreRecordPromptForTab(
  tab: chrome.tabs.Tab | undefined,
  baseGen: number,
  titleOnly = false,
): Promise<void> {
  const detected = detectActiveMeetingTab(tab);
  const tabId = validTabId(readOwnProp(tab, 'id'));
  if (!detected || tabId === undefined) return Promise.resolve();
  const rawUrl = typeof tab?.url === 'string' ? tab.url : detected.url;
  const callKey = preRecordCallSessionKey(detected, rawUrl);
  if (titleOnly && promptTitleSkipCallKeys.get(tabId) === callKey) return Promise.resolve();
  const mySyncSeq = titleOnly ? preRecordSyncSeq : ++preRecordSyncSeq;
  return serializePreRecordSyncForTab(tabId, async () => {
    if (titleOnly && promptTitleSkipCallKeys.get(tabId) === callKey) return;
    const promptGen = preRecordPromptGen;
    const tabGen = preRecordTabGens.get(tabId) ?? 0;
    const isStale = (): boolean =>
      promptGen !== preRecordPromptGen ||
      (preRecordTabGens.get(tabId) ?? 0) !== tabGen ||
      baseGen !== badgeGeneration ||
      (!titleOnly && mySyncSeq !== preRecordSyncSeq) ||
      stopInFlight !== null;
    const enabled = await loadPreRecordPromptEnabled(chrome.storage.local);
    if (!enabled || isStale()) {
      if (!enabled) await unmountPreRecordPrompts();
      return;
    }
    const [dismissed, preMountRecBag] = await Promise.all([
      isPreRecordPromptDismissed(chrome.storage?.session, tabId, callKey, preRecordDismissedFallback),
      chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
    ]);
    if (dismissed || isStale() || readStoredRecording(readStorageProp(preMountRecBag, RECORDING_KEY))) {
      // Force unmount on dismissed calls so a stale prompt from a prior same-document call is always removed.
      if (dismissed) await unmountPreRecordPrompts(tabId, true);
      return;
    }
    const mountId = `m${++preRecordMountSeq}`;
    const config = buildPreRecordPromptConfig({ detected, strings: T, rawUrl, mountId });
    const apis = preRecordPromptApis();
    const mounted = await mountPreRecordPromptIfPermitted(tabId, rawUrl, config, apis);
    if (!mounted) return;
    if (isStale()) {
      await unmountPreRecordPromptFromTab(tabId, apis, callKey, mountId).catch(() => undefined);
      return;
    }
    const [latestRecBag, latestState, latestEnabled, latestDismissed] = await Promise.all([
      chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
      loadStateSafe().catch(() => null),
      loadPreRecordPromptEnabled(chrome.storage.local),
      isPreRecordPromptDismissed(chrome.storage?.session, tabId, callKey, preRecordDismissedFallback),
    ]);
    if (isStale()) {
      await unmountPreRecordPromptFromTab(tabId, apis, callKey, mountId).catch(() => undefined);
      return;
    }
    if (
      readStoredRecording(readStorageProp(latestRecBag, RECORDING_KEY)) ||
      !latestState ||
      !isMeetingsEnabled(latestState) ||
      readActiveAccount(latestState) === null ||
      !latestEnabled ||
      latestDismissed
    ) {
      // Real state invalidation: omit mountId so an idempotent existing prompt with an older mountId is removed too.
      promptTitleSkipCallKeys.delete(tabId);
      await removePromptedTabIds(chrome.storage?.session, [tabId], promptedTabIds);
      await unmountPreRecordPromptFromTab(tabId, apis, callKey).catch(() => undefined);
      return;
    }
    await recordPromptedTabId(chrome.storage?.session, tabId, promptedTabIds);
    // Re-check after awaiting session storage so an unmount triggered mid-write is never missed.
    if (isStale()) {
      promptTitleSkipCallKeys.delete(tabId);
      await removePromptedTabIds(chrome.storage?.session, [tabId], promptedTabIds);
      await unmountPreRecordPromptFromTab(tabId, apis, callKey).catch(() => undefined);
      return;
    }
    promptTitleSkipCallKeys.set(tabId, callKey);
  });
}

function validTabId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? normalizeZero(value) : undefined;
}

async function resolveCurrentRecordingForSync(): Promise<RecordingState | null> {
  const stored = readStoredRecording(
    readStorageProp(await chrome.storage.local.get(RECORDING_KEY).catch(() => undefined), RECORDING_KEY),
  );
  if (!stored) return null;
  const rec = activeRecordings.get(stored.meetingId) ?? stored;
  if (rec.tabId !== undefined) activeRecordingTabId = rec.tabId;
  return rec;
}

async function syncActiveFloatingBar(
  recording?: RecordingState | null,
  elapsedOverrideMs?: number,
  syncOverride?: { pendingCount: number; syncState: LiveNoteSyncState },
): Promise<void> {
  const rec = recording ?? (await resolveCurrentRecordingForSync());
  if (rec?.tabId !== undefined) activeRecordingTabId = rec.tabId;
  const tabId = rec?.tabId ?? activeRecordingTabId;
  if (tabId === null || tabId === undefined) return;
  const now = Date.now();
  const elapsedMs =
    isFiniteNonNegative(elapsedOverrideMs)
      ? normalizeZero(elapsedOverrideMs)
      : rec
        ? recordingElapsedMs(rec, now)
        : 0;
  const status = syncOverride ?? (await liveNoteQueue.getStatus(rec?.meetingId));
  await syncFloatingBarInTab(
    tabId,
    {
      type: 'floating-bar:sync',
      paused: rec?.paused === true,
      elapsedMs,
      resumedAt: rec?.paused === true ? null : now,
      pendingCount: status.pendingCount,
      syncState: status.syncState,
    },
    floatingBarApis(),
  );
}

async function mountActiveFloatingBar(recording: RecordingState, tabUrlHint?: string): Promise<void> {
  const tabId = recording.tabId ?? activeRecordingTabId;
  if (tabId === null || tabId === undefined) return;
  const gen = floatingBarMountGen;
  const isStale = (): boolean =>
    gen !== floatingBarMountGen || stopInFlight !== null || stoppedRecordingIds.has(recording.meetingId);
  if (isStale()) return;
  let tabUrl: string | undefined = tabUrlHint;
  if (typeof chrome.tabs?.get === 'function') {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || isStale()) return;
    tabUrl = typeof tab.url === 'string' ? tab.url : undefined;
  }
  if (!tabUrl || isStale()) return;
  const status = await liveNoteQueue.getStatus(recording.meetingId);
  if (isStale()) return;
  const config = buildFloatingBarConfig({
    recording,
    lang: extensionLang(),
    strings: T,
    pendingCount: status.pendingCount,
    syncState: status.syncState,
  });
  const apis = floatingBarApis();
  const mounted = await mountFloatingBarIfPermitted(tabId, tabUrl, config, apis);
  if (mounted && isStale()) {
    await unmountFloatingBarFromTab(tabId, apis).catch(() => undefined);
  }
}

async function unmountActiveFloatingBar(tabIdOverride?: number): Promise<void> {
  floatingBarMountGen += 1;
  const targets = new Set<number>();
  const override = validTabId(tabIdOverride);
  if (override !== undefined) targets.add(override);
  if (activeRecordingTabId !== null) targets.add(activeRecordingTabId);
  if (targets.size === 0 && override === undefined) {
    const stored = readStoredRecording(
      readStorageProp(await chrome.storage.local.get(RECORDING_KEY).catch(() => undefined), RECORDING_KEY),
    );
    if (stored?.tabId !== undefined) targets.add(stored.tabId);
  }
  if (override === undefined || override === activeRecordingTabId) {
    activeRecordingTabId = null;
  }
  const apis = floatingBarApis();
  await Promise.all([...targets].map((id) => unmountFloatingBarFromTab(id, apis).catch(() => undefined)));
}

const singleAttemptLiveNoteFetch: FetchLike = async (input, init) => {
  const res = await fetch(input, init);
  if (res.status === 429 || res.status === 503) {
    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
    await res.body?.cancel?.().catch(() => undefined);
    const err = new Error(`HTTP ${res.status}`) as Error & { status: number; retryAfterMs?: number };
    err.status = res.status;
    if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
    throw err;
  }
  return res;
};

const liveNoteQueue = createLiveNoteQueue({
  getSessionArea: () => chrome.storage?.session,
  sendNote: async (scope, input, options) => {
    const state = await loadStateSafe();
    const account = readActiveAccount(state);
    if (
      !account ||
      !isScopeActiveInState(scope, state) ||
      account.tokenId !== scope.tokenId ||
      state.apiAddress !== scope.address
    ) {
      throw new LudyError('NOT_SIGNED_IN', 401, 'Session changed');
    }
    // Single retry layer: singleAttemptLiveNoteFetch surfaces 429/503 + Retry-After directly to liveNoteQueue
    // without api.ts retryWhileBusy sleeping across the per-attempt abort window.
    return createClient(state.apiAddress, account.token, singleAttemptLiveNoteFetch).appendMeetingNote(input, options);
  },
  isScopeStillActive: async (meetingId, scope) => {
    if (stoppedRecordingIds.has(meetingId)) return false;
    const [recBag, state] = await Promise.all([
      chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
      loadStateSafe().catch(() => null),
    ]);
    const rec = readStoredRecording(readStorageProp(recBag, RECORDING_KEY));
    if (!rec || !state) return false;
    return (
      rec.meetingId.toLowerCase() === meetingId.toLowerCase() &&
      isVerifiedRecordingScopeActive(rec, state) &&
      rec.orgId === scope.orgId &&
      rec.address === scope.address &&
      rec.tokenId === scope.tokenId
    );
  },
  onDelivered: async (event) => {
    await appendSessionLiveNote(chrome.storage?.session, event.meetingId, {
      elapsedSeconds: event.item.elapsedSeconds,
      stamp: event.stamp,
      text: event.item.isBookmark ? '★' : (event.item.text ?? ''),
      isBookmark: event.item.isBookmark,
      savedAt: event.savedAt,
    }).catch(() => undefined);
    void syncActiveFloatingBar(undefined, undefined, {
      pendingCount: event.pendingCount,
      syncState: event.pendingCount > 0 ? 'queued' : 'saved',
    });
  },
  onStatusChange: (status) => {
    if (activeRecordingTabId !== null) {
      void syncActiveFloatingBar(undefined, undefined, {
        pendingCount: status.pendingCount,
        syncState: status.syncState,
      });
    }
  },
});

async function safeWipeLiveNoteQueue(): Promise<void> {
  try {
    await liveNoteQueue.wipe().catch(() => undefined);
  } catch {
    // Never let session queue wipe errors abort lifecycle cleanup.
  }
}

const EMPTY_PENDING_UPLOAD_SNAPSHOT = Object.freeze({
  orgId: null,
  address: null,
  tokenId: null,
  activeId: null,
  items: Object.freeze({}),
});

let pendingChunkStore: ChunkStore | null = null;
function getPendingChunkStore(): ChunkStore | null {
  if (typeof indexedDB === 'undefined') return null;
  if (!pendingChunkStore) {
    pendingChunkStore = createIndexedDbChunkStore();
  }
  return pendingChunkStore;
}

const pendingUploadQueue = createPendingUploadQueue({
  getStore: getPendingChunkStore,
  getSessionArea: () => chrome.storage?.session,
  resolveActiveScope: async (options) => {
    const state = await loadStateSafe().catch(() => null);
    if (!state || !isMeetingsEnabled(state)) return null;
    const account = readActiveAccount(state);
    if (!account) return null;
    if (account.tokenId) {
      return {
        orgId: account.orgId,
        apiAddress: state.apiAddress,
        appAddress: state.appAddress,
        token: account.token,
        tokenId: account.tokenId,
      };
    }
    if (!options?.resolveMissingTokenId) return null;
    const store = getPendingChunkStore();
    if (!store) return null;
    const rows = await store.list(account.orgId).catch(() => []);
    if (rows.length === 0) return null;
    const me = await createClient(state.apiAddress, account.token)
      .me({ signal: AbortSignal.timeout(START_NETWORK_TIMEOUT_MS) })
      .catch(() => null);
    const meFeatures = me?.features;
    const hasMeetingsFeature =
      isPlainObject(meFeatures) && Object.hasOwn(meFeatures, 'meetings') && meFeatures.meetings === true;
    const hasMeetingsScope = Array.isArray(me?.scopes) && me.scopes.includes('meetings');
    if (!me?.tokenId || me.orgId !== account.orgId || !hasMeetingsFeature || !hasMeetingsScope) return null;
    const latestState = await loadStateSafe().catch(() => null);
    const latestAccount = latestState ? readOwnAccount(latestState.accounts, account.orgId) : undefined;
    if (
      !latestState ||
      !latestAccount ||
      latestState.apiAddress !== state.apiAddress ||
      latestState.appAddress !== state.appAddress ||
      latestAccount.token !== account.token ||
      latestState.activeOrg !== account.orgId ||
      !isMeetingsEnabled(latestState)
    ) {
      return null;
    }
    if (latestAccount.tokenId !== me.tokenId) {
      await saveState(chrome.storage.local, {
        ...latestState,
        accounts: {
          ...latestState.accounts,
          [account.orgId]: { ...latestAccount, tokenId: me.tokenId },
        },
      }).catch(() => undefined);
    }
    return {
      orgId: account.orgId,
      apiAddress: state.apiAddress,
      appAddress: state.appAddress,
      token: account.token,
      tokenId: me.tokenId,
    };
  },
  isScopeStillActive: async (scope: ActivePendingUploadScope) => {
    const state = await loadStateSafe().catch(() => null);
    if (!state || !isMeetingsEnabled(state)) return false;
    const account = readActiveAccount(state);
    if (!account) return false;
    return (
      account.orgId === scope.orgId &&
      account.token === scope.token &&
      account.tokenId === scope.tokenId &&
      state.apiAddress === scope.apiAddress &&
      state.appAddress === scope.appAddress
    );
  },
  readActiveRecordingMeetingId: async () => {
    const bag = await chrome.storage.local.get(RECORDING_KEY);
    const rec = readStoredRecording(readStorageProp(bag, RECORDING_KEY));
    return rec?.meetingId ?? null;
  },
  readPendingScopes: async (meetingIds) => {
    const out: Record<string, RecordingScope | null> = Object.create(null) as Record<string, RecordingScope | null>;
    if (meetingIds.length === 0) return out;
    const keys = meetingIds.map((id) => pendingScopeKey(id));
    const bag = await chrome.storage.local.get(keys);
    for (const id of meetingIds) {
      out[id] = readPendingScope(readStorageProp(bag, pendingScopeKey(id)));
    }
    return out;
  },
  scopeMatchesActive: (storedScope, activeScope) => {
    if (!storedScope.tokenId || storedScope.tokenId !== activeScope.tokenId) return false;
    if (storedScope.orgId !== activeScope.orgId) return false;
    return scopeAddressMatches(storedScope.address, {
      appAddress: activeScope.appAddress,
      apiAddress: activeScope.apiAddress,
    });
  },
  resolveUploadMode: async (scope, signal) => {
    const cfg = await createClient(scope.apiAddress, scope.token)
      .config({ signal })
      .catch(() => ({ uploads: 'direct' as const }));
    return cfg.uploads;
  },
  uploadRecording: (store, scope, uploads, meta, signal) =>
    uploadSavedDetailed({ store }, createClient(scope.apiAddress, scope.token), uploads, meta, {
      signal,
      maxRetries: 0,
    }),
  onUploaded: async (meta, scope) => {
    await chrome.storage.local.remove(pendingScopeKey(meta.meetingId)).catch(() => undefined);
    const lostBag = await chrome.storage.local.get(LOST_KEY).catch(() => undefined);
    const existingLost = readLost(readStorageProp(lostBag, LOST_KEY));
    if (existingLost && existingLost.meetingId === meta.meetingId && !existingLost.uploaded) {
      await chrome.storage.local.set({ [LOST_KEY]: { ...existingLost, uploaded: true } }).catch(() => undefined);
    }
    const lengthSeconds =
      typeof meta.elapsedMs === 'number' && Number.isFinite(meta.elapsedMs) && meta.elapsedMs > 0
        ? Math.max(0, Math.round(meta.elapsedMs / 1000))
        : 0;
    await recordUploadedRecentMeetingOnce({
      meetingId: meta.meetingId,
      title: meta.title,
      recordedAtMs: Date.now(),
      lengthSeconds,
      orgId: scope.orgId,
      address: scope.apiAddress,
      tokenId: scope.tokenId,
    }).catch(() => undefined);
  },
  onPermanentEmpty: async (meta) => {
    await chrome.storage.local.remove(pendingScopeKey(meta.meetingId)).catch(() => undefined);
  },
});

function addBoundedSet(set: Set<string>, id: string): void {
  set.delete(id);
  set.add(id);
  if (set.size > MAX_TRACKED_RECORDING_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

function setBoundedMap<V>(map: Map<string, V>, id: string, value: V): void {
  map.delete(id);
  map.set(id, value);
  if (map.size > MAX_TRACKED_RECORDING_IDS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function recordStoppedRecordingId(meetingId: string): void {
  addBoundedSet(stoppedRecordingIds, meetingId);
}

function serializeMeetingTerminal<T>(meetingId: string, fn: () => Promise<T>): Promise<T> {
  const prev = terminalQueues.get(meetingId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  terminalQueues.set(meetingId, settled);
  void settled.finally(() => {
    if (terminalQueues.get(meetingId) === settled) {
      terminalQueues.delete(meetingId);
    }
  });
  return run;
}

async function closeOffscreenOnce(meetingId?: string): Promise<void> {
  if (meetingId !== undefined && closedOffscreenIds.has(meetingId)) return;
  let closed = true;
  if (typeof chrome.offscreen?.closeDocument === 'function') {
    closed = await chrome.offscreen.closeDocument().then(
      () => true,
      () => false,
    );
  }
  if (meetingId !== undefined && closed) {
    addBoundedSet(closedOffscreenIds, meetingId);
  }
}

function readStoredRecording(raw: unknown): RecordingState | undefined {
  if (!isPlainObject(raw)) return undefined;
  const meetingId = cleanStoredIdentifier(readStorageProp(raw, 'meetingId'));
  const rawTitle = readStorageProp(raw, 'title');
  const rawStartedAt = readStorageProp(raw, 'startedAt');
  if (!meetingId || typeof rawTitle !== 'string' || !isFiniteNonNegative(rawStartedAt)) return undefined;
  const orgId = cleanStoredIdentifier(readStorageProp(raw, 'orgId'));
  const address = cleanStoredIdentifier(readStorageProp(raw, 'address'));
  const tokenId = cleanStoredIdentifier(readStorageProp(raw, 'tokenId'));
  const tabId = validTabId(readStorageProp(raw, 'tabId'));
  const rawPaused = readStorageProp(raw, 'paused');
  const rawElapsedMs = readStorageProp(raw, 'elapsedMs');
  const rawResumedAt = readStorageProp(raw, 'resumedAt');
  return {
    meetingId,
    title: sanitizeStoredTitle(rawTitle),
    startedAt: normalizeZero(rawStartedAt),
    keepVideo: readStorageProp(raw, 'keepVideo') === true,
    micMissing: readStorageProp(raw, 'micMissing') === true,
    ...(readStorageProp(raw, 'videoMissing') === true ? { videoMissing: true } : {}),
    ...(orgId ? { orgId } : {}),
    ...(address ? { address } : {}),
    ...(tokenId ? { tokenId } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
    ...(typeof rawPaused === 'boolean' ? { paused: rawPaused } : {}),
    ...(isFiniteNonNegative(rawElapsedMs) ? { elapsedMs: normalizeZero(rawElapsedMs) } : {}),
    ...(isFiniteNonNegative(rawResumedAt) ? { resumedAt: normalizeZero(rawResumedAt) } : {}),
  };
}

async function safeClearSessionLiveNotes(): Promise<void> {
  try {
    await clearSessionLiveNotes(chrome.storage?.session).catch(() => undefined);
  } catch {
    // Never let session-storage failures abort local cleanup or crash listeners.
  }
}

async function removeMatchingRecordingKeyStatus(meetingId: string): Promise<'removed' | 'other' | 'failed'> {
  let currentRec: RecordingState | undefined;
  let readOk = true;
  let hasStoredKey = false;
  try {
    const raw = readStorageProp(await chrome.storage.local.get(RECORDING_KEY), RECORDING_KEY);
    hasStoredKey = raw !== undefined;
    currentRec = readStoredRecording(raw);
  } catch {
    readOk = false;
  }
  if (!readOk || currentRec?.meetingId === meetingId || (hasStoredKey && currentRec === undefined)) {
    return (await removeRecordingKeyWithRetry()) ? 'removed' : 'failed';
  }
  return currentRec !== undefined ? 'other' : 'removed';
}

async function removeMatchingRecordingKey(meetingId: string): Promise<boolean> {
  return (await removeMatchingRecordingKeyStatus(meetingId)) !== 'failed';
}

async function recordUploadedRecentMeetingOnce(input: {
  meetingId: string;
  title: string;
  recordedAtMs: number;
  lengthSeconds?: number | undefined;
  orgId?: string | undefined;
  address?: string | undefined;
  tokenId?: string | undefined;
  recording?: RecordingState | undefined;
  state?: State | undefined;
}): Promise<void> {
  if (recordedRecentMeetingIds.has(input.meetingId)) return;
  const state = input.state ?? (await loadStateSafe());
  const orgId = input.orgId ?? input.recording?.orgId;
  const tokenId = input.tokenId ?? input.recording?.tokenId;
  const address = input.address ?? input.recording?.address ?? state.apiAddress;
  const matchingAccount = readOwnAccount(state.accounts, orgId);
  const stillSignedIn =
    matchingAccount !== undefined &&
    (matchingAccount.tokenId === undefined || matchingAccount.tokenId === tokenId);
  if (!stillSignedIn) return;
  const recentKey = recentMeetingsAccountKey({
    appAddress: state.appAddress,
    apiAddress: address,
    orgId,
    tokenId,
  });
  if (!recentKey) return;
  const lengthSeconds =
    typeof input.lengthSeconds === 'number' && Number.isFinite(input.lengthSeconds) && input.lengthSeconds >= 0
      ? Math.round(input.lengthSeconds)
      : input.recording && input.recording.meetingId === input.meetingId
        ? Math.max(0, Math.round(recordingElapsedMs(input.recording, input.recordedAtMs) / 1000))
        : 0;
  await recordRecentMeeting(chrome.storage.local, recentKey, {
    meetingId: input.meetingId,
    title: input.title,
    recordedAtMs: input.recordedAtMs,
    lengthSeconds,
    status: 'uploaded',
  });
  addBoundedSet(recordedRecentMeetingIds, input.meetingId);
}

async function applyLostBadge(gen: number): Promise<void> {
  if (gen !== badgeGeneration) return;
  await Promise.all([
    safeBadgeCall(() => chrome.action?.setBadgeText?.({ text: '!' })),
    safeBadgeCall(() => chrome.action?.setBadgeBackgroundColor?.({ color: '#b54708' })),
    safeBadgeCall(() => chrome.action?.setTitle?.({ title: T.lostTitle })),
  ]);
}

async function setBadge(state: RecordingState | null, elapsedMs?: number): Promise<void> {
  const gen = ++badgeGeneration;
  if (!state) {
    const [storedLost, appState] = await Promise.all([
      chrome.storage.local.get(LOST_KEY).catch(() => ({}) as Record<string, unknown>),
      loadStateSafe().catch(() => null),
    ]);
    if (gen !== badgeGeneration) return;
    if (appState && hasActiveLostForState(readStorageProp(storedLost, LOST_KEY), appState)) {
      await applyLostBadge(gen);
      return;
    }
    await Promise.all([
      safeBadgeCall(() => chrome.action?.setBadgeText?.({ text: '' })),
      safeBadgeCall(() => chrome.action?.setTitle?.({ title: 'Ludy' })),
    ]);
    if (gen !== badgeGeneration) return;
    if (typeof chrome.tabs?.query === 'function') {
      void refreshLiveMeetingBadge();
    }
    return;
  }
  const shownMs = isFiniteNonNegative(elapsedMs) ? normalizeZero(elapsedMs) : recordingElapsedMs(state);
  if (state.paused === true) {
    await Promise.all([
      safeBadgeCall(() => chrome.action?.setBadgeText?.({ text: '||' })),
      safeBadgeCall(() => chrome.action?.setBadgeBackgroundColor?.({ color: '#d97706' })),
      safeBadgeCall(() => chrome.action?.setTitle?.({ title: `${T.pausedTitle} (${formatClock(shownMs)})` })),
    ]);
    return;
  }
  // Keep global badge tooltip title-free so switching accounts never exposes a recording title across members/orgs.
  await Promise.all([
    safeBadgeCall(() => chrome.action?.setBadgeText?.({ text: 'REC' })),
    safeBadgeCall(() => chrome.action?.setBadgeBackgroundColor?.({ color: '#d92d20' })),
    safeBadgeCall(() => chrome.action?.setTitle?.({ title: `${T.recordingTitle} (${formatClock(shownMs)})` })),
  ]);
}

async function refreshLiveMeetingBadge(opts?: { titleOnly?: boolean }): Promise<void> {
  if (typeof chrome.tabs?.query !== 'function' || typeof chrome.action?.setBadgeText !== 'function') return;
  const baseGen = badgeGeneration;
  const seq = ++liveRefreshSeq;
  try {
    let stored: unknown;
    try {
      stored = await chrome.storage.local.get([RECORDING_KEY, LOST_KEY, STATE_KEY]);
    } catch {
      return;
    }
    if (baseGen !== badgeGeneration || seq !== liveRefreshSeq) return;
    if (readStoredRecording(readStorageProp(stored, RECORDING_KEY))) return;

    const state = readState(readStorageProp(stored, STATE_KEY));
    if (hasActiveLostForState(readStorageProp(stored, LOST_KEY), state)) {
      await applyLostBadge(baseGen);
      return;
    }
    if (!isMeetingsEnabled(state) || readActiveAccount(state) === null) {
      await Promise.all([
        safeBadgeCall(() => chrome.action?.setBadgeText?.({ text: '' })),
        safeBadgeCall(() => chrome.action?.setTitle?.({ title: 'Ludy' })),
        unmountPreRecordPrompts(),
      ]);
      return;
    }

    let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    if (tabs.length === 0) {
      tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    }
    if (baseGen !== badgeGeneration || seq !== liveRefreshSeq) return;

    let latestStored: unknown;
    try {
      latestStored = await chrome.storage.local.get([RECORDING_KEY, LOST_KEY, STATE_KEY]);
    } catch {
      return;
    }
    if (
      baseGen !== badgeGeneration ||
      seq !== liveRefreshSeq ||
      readStoredRecording(readStorageProp(latestStored, RECORDING_KEY))
    ) {
      return;
    }
    const latestState = readState(readStorageProp(latestStored, STATE_KEY));
    if (hasActiveLostForState(readStorageProp(latestStored, LOST_KEY), latestState)) {
      await applyLostBadge(baseGen);
      return;
    }
    if (!isMeetingsEnabled(latestState) || readActiveAccount(latestState) === null) {
      await Promise.all([
        safeBadgeCall(() => chrome.action?.setBadgeText?.({ text: '' })),
        safeBadgeCall(() => chrome.action?.setTitle?.({ title: 'Ludy' })),
        unmountPreRecordPrompts(),
      ]);
      return;
    }

    const detected = detectActiveMeetingTab(tabs[0]);
    if (detected) {
      await Promise.all([
        safeBadgeCall(() => chrome.action?.setBadgeText?.({ text: '●' })),
        safeBadgeCall(() => chrome.action?.setBadgeBackgroundColor?.({ color: '#16a34a' })),
        safeBadgeCall(() =>
          chrome.action?.setTitle?.({
            title: T.detectedBadgeTitle.replace('{platform}', meetingPlatformLabel(detected.platform)),
          }),
        ),
      ]);
      void syncPreRecordPromptForTab(tabs[0], baseGen, opts?.titleOnly === true).catch(() => undefined);
    } else {
      await Promise.all([
        safeBadgeCall(() => chrome.action?.setBadgeText?.({ text: '' })),
        safeBadgeCall(() => chrome.action?.setTitle?.({ title: 'Ludy' })),
      ]);
    }
  } catch {
    // Never fail the background service worker on transient tab/action errors.
  }
}

async function refreshIdleBadgeWithoutTabs(): Promise<void> {
  if (typeof chrome.action?.setBadgeText !== 'function') return;
  const baseGen = badgeGeneration;
  const seq = ++liveRefreshSeq;
  try {
    const [recBag, lostBag, state] = await Promise.all([
      chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
      chrome.storage.local.get(LOST_KEY).catch(() => undefined),
      loadStateSafe().catch(() => null),
    ]);
    if (baseGen !== badgeGeneration || seq !== liveRefreshSeq) return;
    if (readStoredRecording(readStorageProp(recBag, RECORDING_KEY))) return;
    if (state && hasActiveLostForState(readStorageProp(lostBag, LOST_KEY), state)) {
      await applyLostBadge(baseGen);
      return;
    }
    await Promise.all([
      safeBadgeCall(() => chrome.action?.setBadgeText?.({ text: '' })),
      safeBadgeCall(() => chrome.action?.setTitle?.({ title: 'Ludy' })),
    ]);
  } catch {
    // Never fail the background service worker on transient storage/action errors.
  }
}

// The recording ended by itself (A1, #3159): the badge says "!" (not "REC", nothing is recording) until the member opens the popup, which
// shows when and why. No new permission: the badge and the storage the extension already uses.
async function markLost(lost: LostState): Promise<void> {
  const wasAlreadyStopped = stoppedRecordingIds.has(lost.meetingId);
  if (!wasAlreadyStopped) {
    stopEpoch += 1;
  }
  recordStoppedRecordingId(lost.meetingId);
  if (lost.uploaded) addBoundedSet(uploadedRecordingIds, lost.meetingId);
  badgeGeneration += 1;
  // Capture pending start scope synchronously before awaiting the per-meeting terminal queue.
  const capturedInFlightScope = !wasAlreadyStopped ? inFlightStartScope : null;
  await serializeMeetingTerminal(lost.meetingId, async () => {
    const scopeStorageKey = pendingScopeKey(lost.meetingId);
    let recordingReadFailed = false;
    const [storedRec, storedScopeRec, state] = await Promise.all([
      chrome.storage.local.get(RECORDING_KEY).catch(() => {
        recordingReadFailed = true;
        return {} as Record<string, unknown>;
      }),
      chrome.storage.local.get(scopeStorageKey).catch(() => ({}) as Record<string, unknown>),
      loadStateSafe().catch(() => undefined),
    ]);
    const rawExisting = readStorageProp(storedRec, RECORDING_KEY);
    const existing = readStoredRecording(rawExisting);
    const corruptedExisting = !recordingReadFailed && rawExisting !== undefined && existing === undefined;
    if (existing && !activeRecordings.has(existing.meetingId)) {
      setBoundedMap(activeRecordings, existing.meetingId, existing);
    }
    const cachedRecording =
      activeRecordings.get(lost.meetingId) ??
      (existing && existing.meetingId === lost.meetingId ? existing : undefined);
    const hasOtherLiveRecording = [...activeRecordings.keys()].some(
      (id) => id !== lost.meetingId && !stoppedRecordingIds.has(id),
    );
    const ownsRecording = recordingReadFailed
      ? !hasOtherLiveRecording && !(wasAlreadyStopped && startInFlight !== null)
      : !existing || existing.meetingId === lost.meetingId;
    const storedScope = readPendingScope(readStorageProp(storedScopeRec, scopeStorageKey));
    const pendingScope =
      pendingStartScopes.get(lost.meetingId) ??
      storedScope ??
      (ownsRecording ? capturedInFlightScope : null);
    const orgId = cachedRecording?.orgId ?? pendingScope?.orgId;
    const tokenId = cachedRecording?.tokenId ?? pendingScope?.tokenId;
    const address = cachedRecording?.address ?? pendingScope?.address ?? state?.apiAddress;
    if (orgId && address) {
      setBoundedMap(pendingStartScopes, lost.meetingId, {
        orgId,
        address,
        ...(tokenId ? { tokenId } : {}),
      });
    }
    const scopedLost: LostState = {
      ...lost,
      ...(orgId ? { orgId } : {}),
      ...(address ? { address } : {}),
      ...(tokenId ? { tokenId } : {}),
    };
    // Persist LOST_KEY before deleting RECORDING_KEY so storage.onChanged never sees both absent.
    // Skip overwriting LOST_KEY if a newer, different recording already owns RECORDING_KEY.
    if (ownsRecording) {
      await chrome.storage.local.set({ [LOST_KEY]: scopedLost }).catch(() => undefined);
      if (recordingReadFailed || corruptedExisting || existing?.meetingId === lost.meetingId) {
        await chrome.storage.local.remove(RECORDING_KEY).catch(() => undefined);
      }
      await safeClearSessionLiveNotes();
      await safeWipeLiveNoteQueue();
      await unmountActiveFloatingBar(cachedRecording?.tabId);
    }
    if (lost.uploaded) {
      await chrome.storage.local.remove(scopeStorageKey).catch(() => undefined);
      await recordUploadedRecentMeetingOnce({
        meetingId: lost.meetingId,
        title: lost.title,
        recordedAtMs: lost.at,
        orgId: scopedLost.orgId,
        address: scopedLost.address,
        tokenId: scopedLost.tokenId,
        recording: cachedRecording,
        state,
      }).catch(() => undefined);
    } else if (scopedLost.orgId && scopedLost.address) {
      await chrome.storage.local
        .set({
          [scopeStorageKey]: {
            orgId: scopedLost.orgId,
            address: scopedLost.address,
            ...(scopedLost.tokenId ? { tokenId: scopedLost.tokenId } : {}),
          },
        })
        .catch(() => undefined);
    }
    if (ownsRecording) {
      const gen = ++badgeGeneration;
      if (state && isScopeActiveInState(scopedLost, state)) {
        await applyLostBadge(gen).catch(() => undefined);
      } else {
        await setBadge(null).catch(() => undefined);
      }
      if (stopInFlight === null) {
        await closeOffscreenOnce(lost.meetingId);
      } else {
        // Defer closing offscreen while runStop() awaits capture-stop so we never sever its IPC reply;
        // runStop() closes offscreen once via closeOffscreenOnce(), with a fallback once stopInFlight settles.
        const activeStop = stopInFlight;
        void activeStop.finally(() => {
          if (startInFlight === null && stopInFlight === null) {
            void closeOffscreenOnce(lost.meetingId);
          }
        });
      }
    }
  });
  if (!lost.uploaded) {
    void pendingUploadQueue.trigger('post_stop');
  }
}

async function removeRecordingKeyWithRetry(): Promise<boolean> {
  await safeClearSessionLiveNotes();
  await safeWipeLiveNoteQueue();
  const first = await chrome.storage.local.remove(RECORDING_KEY).then(() => true, () => false);
  if (first) return true;
  return chrome.storage.local.remove(RECORDING_KEY).then(() => true, () => false);
}

async function isOffscreenCaptureLive(): Promise<boolean> {
  const offscreenOpen = await isOffscreenOpen();
  if (offscreenOpen === false) return false;
  try {
    const status = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'capture-status' })) as { active?: unknown } | undefined;
    if (status && typeof status.active === 'boolean') return status.active;
    return true;
  } catch (error) {
    if (offscreenOpen === 'unknown' && isNoReceiverError(error)) return false;
    return true;
  }
}

async function reconcileStaleRecording(): Promise<'none' | 'cleared' | 'live' | 'read_failed' | 'remove_failed'> {
  let rawStored: unknown;
  try {
    rawStored = readStorageProp(await chrome.storage.local.get(RECORDING_KEY), RECORDING_KEY);
  } catch {
    return 'read_failed';
  }
  if (rawStored === undefined) return 'none';
  const stored = readStoredRecording(rawStored);
  if (!stored) {
    if (await isOffscreenCaptureLive()) return 'live';
    const removed = await removeRecordingKeyWithRetry();
    if (!removed) return 'remove_failed';
    await setBadge(null).catch(() => undefined);
    return 'cleared';
  }
  if (!stoppedRecordingIds.has(stored.meetingId) && (await isOffscreenCaptureLive())) return 'live';
  recordStoppedRecordingId(stored.meetingId);
  const removed = await removeRecordingKeyWithRetry();
  if (!removed) return 'remove_failed';
  await setBadge(null).catch(() => undefined);
  await closeOffscreenOnce(stored.meetingId).catch(() => undefined);
  return 'cleared';
}

function isStartSessionStillActive(
  scope: RecordingScope,
  token: string,
  appAddress: string,
  state: State,
): boolean {
  const account = readActiveAccount(state);
  return (
    account !== null &&
    account.token === token &&
    state.appAddress === appAddress &&
    isScopeActiveInState(scope, state)
  );
}

async function rollbackStartedCapture(meetingId: string, reason: 'signedOut' | 'setup'): Promise<StartReply> {
  const alreadyStopped = stoppedRecordingIds.has(meetingId);
  recordStoppedRecordingId(meetingId);
  if (!alreadyStopped) {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'capture-stop' }).catch(() => undefined);
  }
  await serializeMeetingTerminal(meetingId, async () => {
    await removeMatchingRecordingKey(meetingId).catch(() => undefined);
    await unmountActiveFloatingBar().catch(() => undefined);
    if (!alreadyStopped || uploadedRecordingIds.has(meetingId)) {
      await chrome.storage.local.remove(pendingScopeKey(meetingId)).catch(() => undefined);
    }
    await closeOffscreenOnce(meetingId).catch(() => undefined);
    await setBadge(null).catch(() => undefined);
  });
  if (activeStopEpoch !== null) {
    abortedStartStopEpoch = activeStopEpoch;
  }
  return { ok: false, reason };
}

async function start(request: StartRequest): Promise<StartReply> {
  startSeq += 1;
  const startStopEpoch = stopEpoch;
  // The consent gate, again: the popup cannot skip it.
  const blocker = consentBlocker(request);
  if (blocker) return { ok: false, reason: blocker };
  const liveState = await reconcileStaleRecording();
  if (liveState === 'live' || liveState === 'remove_failed') return { ok: false, reason: 'busy' };
  if (liveState === 'read_failed') return { ok: false, reason: 'setup' };
  let state: State;
  try {
    state = await loadStateSafe();
  } catch {
    return { ok: false, reason: 'setup' };
  }
  const account = readActiveAccount(state);
  if (!account || !isMeetingsEnabled(state)) return { ok: false, reason: 'signedOut' };
  let hasPermissions = false;
  try {
    hasPermissions = await chrome.permissions.contains({ permissions: ['tabCapture', 'offscreen'] });
  } catch {
    return { ok: false, reason: 'permission' };
  }
  if (!hasPermissions) return { ok: false, reason: 'permission' };
  if (stopInFlight !== null || stopEpoch !== startStopEpoch) {
    if (activeStopEpoch !== null) abortedStartStopEpoch = activeStopEpoch;
    return { ok: false, reason: 'setup' };
  }
  const client = createClient(state.apiAddress, account.token);
  let meError: unknown = null;
  const [{ uploads }, me, offscreenReady] = await Promise.all([
    client.config({ signal: AbortSignal.timeout(START_NETWORK_TIMEOUT_MS) }).catch(() => ({ uploads: 'direct' as const })),
    client.me({ signal: AbortSignal.timeout(START_NETWORK_TIMEOUT_MS) }).catch((error: unknown) => {
      meError = error;
      return null;
    }),
    ensureOffscreen().then(
      () => true,
      () => false,
    ),
  ]);
  if (meError instanceof LudyError && meError.status === 401) {
    await closeOffscreen();
    return { ok: false, reason: 'signedOut' };
  }
  const meFeatures = me?.features;
  const hasMeetingsFeature =
    isPlainObject(meFeatures) && Object.hasOwn(meFeatures, 'meetings') && meFeatures.meetings === true;
  const meScopes = me?.scopes;
  const hasMeetingsScope = Array.isArray(meScopes) && meScopes.includes('meetings');
  // Never start an unrecoverable recording without a verified owner tokenId and active Meetings entitlement (#4725, #10822).
  if (!me?.tokenId || me.orgId !== account.orgId || !hasMeetingsFeature || !hasMeetingsScope || !offscreenReady) {
    await closeOffscreen();
    return { ok: false, reason: 'setup' };
  }
  let currentState: State;
  try {
    currentState = await loadStateSafe();
  } catch {
    await closeOffscreen();
    return { ok: false, reason: 'setup' };
  }
  const currentAccount = readOwnAccount(currentState.accounts, account.orgId);
  if (
    !currentAccount ||
    !isScopeActiveInState(
      {
        orgId: account.orgId,
        address: state.apiAddress,
        ...(account.tokenId !== undefined ? { tokenId: account.tokenId } : {}),
      },
      currentState,
    ) ||
    currentAccount.token !== account.token ||
    currentState.appAddress !== state.appAddress
  ) {
    await closeOffscreen();
    return { ok: false, reason: 'signedOut' };
  }
  if (currentAccount.tokenId !== me.tokenId) {
    try {
      await saveState(chrome.storage.local, {
        ...currentState,
        accounts: { ...currentState.accounts, [account.orgId]: { ...currentAccount, tokenId: me.tokenId } },
      });
    } catch {
      await closeOffscreen();
      return { ok: false, reason: 'setup' };
    }
  }
  const scope: RecordingScope = {
    orgId: account.orgId,
    address: state.apiAddress,
    tokenId: me.tokenId,
  };
  if (stopInFlight !== null || stopEpoch !== startStopEpoch) {
    await closeOffscreen();
    if (activeStopEpoch !== null) abortedStartStopEpoch = activeStopEpoch;
    return { ok: false, reason: 'setup' };
  }
  // Clear any stale LOST_KEY from a prior recording BEFORE starting capture so an early onLost for this recording can never be wiped.
  try {
    await chrome.storage.local.remove(LOST_KEY);
  } catch {
    await closeOffscreen();
    await setBadge(null).catch(() => undefined);
    return { ok: false, reason: 'setup' };
  }
  if (stopInFlight !== null || stopEpoch !== startStopEpoch) {
    await closeOffscreen();
    await setBadge(null).catch(() => undefined);
    if (activeStopEpoch !== null) abortedStartStopEpoch = activeStopEpoch;
    return { ok: false, reason: 'setup' };
  }
  const message: CaptureStart = {
    target: 'offscreen',
    type: 'capture-start',
    address: state.apiAddress,
    token: account.token,
    orgId: account.orgId,
    uploads,
    title: request.title,
    consentMethod: request.consentMethod as ConsentMethod,
    consentAgreed: request.consentAgreed,
    keepVideo: request.keepVideo,
    liveNotes: request.liveNotes,
    ...(request.summaryTemplate ? { summaryTemplate: request.summaryTemplate } : {}),
    ...(request.language ? { language: request.language } : {}),
    ...(request.visibility ? { visibility: request.visibility } : {}),
    streamId: request.streamId,
    ...(request.joinUrl ? { joinUrl: request.joinUrl } : {}),
    ...(request.projectId ? { projectId: request.projectId } : {}),
    ...(request.partyId ? { partyId: request.partyId } : {}),
  };
  let sendOutcome: { aborted: true } | { aborted: false; reply: StartReply };
  inFlightStartScope = scope;
  try {
    sendOutcome = await sendCaptureStartToOffscreen(
      message,
      () => stopEpoch !== startStopEpoch || stopInFlight !== null,
    );
  } catch {
    await closeOffscreen();
    await setBadge(null).catch(() => undefined);
    return { ok: false, reason: 'setup' };
  } finally {
    if (inFlightStartScope === scope) inFlightStartScope = null;
  }
  if (sendOutcome.aborted) {
    const abortState = await loadStateSafe().catch(() => null);
    await closeOffscreen();
    await setBadge(null).catch(() => undefined);
    if (activeStopEpoch !== null) abortedStartStopEpoch = activeStopEpoch;
    const scopeStillActive =
      abortState !== null && isStartSessionStillActive(scope, account.token, state.appAddress, abortState);
    return { ok: false, reason: abortState && !scopeStillActive ? 'signedOut' : 'setup' };
  }
  const { reply } = sendOutcome;
  if (!reply.ok) {
    await closeOffscreen();
    await setBadge(null).catch(() => undefined);
    return reply;
  }
  const recording: RecordingState = {
    meetingId: reply.meetingId,
    title: request.title.trim(),
    startedAt: reply.startedAt,
    keepVideo: reply.videoMissing ? false : request.keepVideo,
    micMissing: reply.micMissing,
    ...(reply.videoMissing ? { videoMissing: true } : {}),
    ...(request.tabId !== undefined ? { tabId: request.tabId } : {}),
    ...scope,
  };
  setBoundedMap(pendingStartScopes, reply.meetingId, scope);
  setBoundedMap(activeRecordings, reply.meetingId, recording);
  if (stoppedRecordingIds.has(reply.meetingId)) {
    await serializeMeetingTerminal(reply.meetingId, async () => {
      await removeMatchingRecordingKey(reply.meetingId).catch(() => undefined);
      await setBadge(null).catch(() => undefined);
      await closeOffscreenOnce(reply.meetingId).catch(() => undefined);
    });
    return { ok: false, reason: 'setup' };
  }
  let postStartState: State;
  try {
    postStartState = await loadStateSafe();
  } catch {
    return rollbackStartedCapture(reply.meetingId, 'setup');
  }
  if (!isStartSessionStillActive(scope, account.token, state.appAddress, postStartState)) {
    return rollbackStartedCapture(reply.meetingId, 'signedOut');
  }
  if (stopEpoch !== startStopEpoch || stopInFlight !== null) {
    if (stopInFlight !== null) {
      // Explicit user stop() arrived while capture-start was in flight for the still-active account:
      // hand off directly to the awaiting runStop() without persisting RECORDING_KEY or flashing REC.
      pendingStopHandoffRecording = recording;
      return reply;
    }
    return rollbackStartedCapture(reply.meetingId, 'setup');
  }
  try {
    await chrome.storage.local.set({
      [RECORDING_KEY]: recording,
      [pendingScopeKey(reply.meetingId)]: scope,
    });
  } catch {
    return rollbackStartedCapture(reply.meetingId, 'setup');
  }
  if (stoppedRecordingIds.has(reply.meetingId)) {
    await serializeMeetingTerminal(reply.meetingId, async () => {
      await removeMatchingRecordingKey(reply.meetingId).catch(() => undefined);
      if (uploadedRecordingIds.has(reply.meetingId)) {
        await chrome.storage.local.remove(pendingScopeKey(reply.meetingId)).catch(() => undefined);
      }
      await setBadge(null).catch(() => undefined);
      await closeOffscreenOnce(reply.meetingId).catch(() => undefined);
    });
    return { ok: false, reason: 'setup' };
  }
  let postPersistState: State;
  try {
    postPersistState = await loadStateSafe();
  } catch {
    return rollbackStartedCapture(reply.meetingId, 'setup');
  }
  if (!isStartSessionStillActive(scope, account.token, state.appAddress, postPersistState)) {
    return rollbackStartedCapture(reply.meetingId, 'signedOut');
  }
  if (stopEpoch !== startStopEpoch && stopInFlight === null) {
    return rollbackStartedCapture(reply.meetingId, 'setup');
  }
  if (stopInFlight === null) {
    activeRecordingTabId = recording.tabId ?? null;
    await setBadge(recording).catch(() => undefined);
    if (recording.tabId !== undefined) {
      // Read the raw tab URL first because request.joinUrl strips query/hash (needed for Teams /v2?meetingjoin=true and Zoom query keys).
      let recordedTabUrl: string | undefined;
      if (typeof chrome.tabs?.get === 'function') {
        const tab = await chrome.tabs.get(recording.tabId).catch(() => null);
        recordedTabUrl = typeof tab?.url === 'string' && tab.url.length > 0 ? tab.url : undefined;
      }
      if (!recordedTabUrl) recordedTabUrl = request.joinUrl;
      const recordedMeeting = detectActiveMeetingTab(recordedTabUrl ? { url: recordedTabUrl } : null);
      if (recordedMeeting) {
        await markPreRecordPromptDismissed(
          chrome.storage?.session,
          recording.tabId,
          preRecordCallSessionKey(recordedMeeting, recordedTabUrl),
          preRecordDismissedFallback,
        ).catch(() => undefined);
      }
    }
    void unmountPreRecordPrompts().catch(() => undefined);
    void mountActiveFloatingBar(recording, request.joinUrl).catch(() => undefined);
  }
  return reply;
}

async function isOffscreenOpen(): Promise<boolean | 'unknown'> {
  if (!chrome.offscreen) return false;
  if (typeof chrome.runtime.getContexts !== 'function') return 'unknown';
  try {
    const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return open.length > 0;
  } catch {
    return 'unknown';
  }
}

let startInFlight: Promise<StartReply> | null = null;
let stopInFlight: Promise<StopReply> | null = null;
let pauseInFlight: Promise<PauseReply> | null = null;

function startLocked(request: StartRequest): Promise<StartReply> {
  if (startInFlight || stopInFlight) return Promise.resolve({ ok: false, reason: 'busy' });
  const task = start(request).finally(() => {
    if (startInFlight === task) startInFlight = null;
  });
  startInFlight = task;
  return task;
}

function isPauseInvalidated(epoch: number, meetingId?: string): boolean {
  return epoch !== stopEpoch || stopInFlight !== null || (meetingId !== undefined && stoppedRecordingIds.has(meetingId));
}

function setPaused(wantPaused: boolean): Promise<PauseReply> {
  if (stopInFlight) return Promise.resolve({ ok: false, reason: 'idle' });
  const epoch = stopEpoch;
  const run = (pauseInFlight ?? Promise.resolve<PauseReply>({ ok: false, reason: 'idle' })).then(
    () => runPauseToggle(wantPaused, epoch),
    () => runPauseToggle(wantPaused, epoch),
  );
  const tracked = run.finally(() => {
    if (pauseInFlight === tracked) pauseInFlight = null;
  });
  pauseInFlight = tracked;
  return tracked;
}

async function runPauseToggle(wantPaused: boolean, epoch: number): Promise<PauseReply> {
  if (isPauseInvalidated(epoch)) return { ok: false, reason: 'idle' };
  const [storedRecBag, initialState] = await Promise.all([
    chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
    loadStateSafe().catch(() => null),
  ]);
  const stored = readStoredRecording(readStorageProp(storedRecBag, RECORDING_KEY));
  const initialAccount = initialState ? readActiveAccount(initialState) : null;
  if (
    !stored ||
    !initialState ||
    !initialAccount ||
    !isVerifiedRecordingScopeActive(stored, initialState) ||
    isPauseInvalidated(epoch, stored.meetingId)
  ) {
    return { ok: false, reason: 'idle' };
  }
  let reply: PauseReply | null = null;
  try {
    const raw = (await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: wantPaused ? 'capture-pause' : 'capture-resume',
    })) as PauseReply | undefined;
    if (raw && typeof raw.ok === 'boolean') reply = raw;
  } catch {
    reply = null;
  }
  if (isPauseInvalidated(epoch, stored.meetingId)) {
    return { ok: false, reason: 'idle' };
  }
  if (!reply) return { ok: false, reason: 'error' };
  if (!reply.ok) {
    if (reply.reason === 'idle' && !(await isOffscreenCaptureLive()) && !isPauseInvalidated(epoch, stored.meetingId)) {
      recordStoppedRecordingId(stored.meetingId);
      await serializeMeetingTerminal(stored.meetingId, async () => {
        const outcome = await removeMatchingRecordingKeyStatus(stored.meetingId).catch(() => 'failed' as const);
        if (outcome !== 'other') {
          await setBadge(null).catch(() => undefined);
          if (stopInFlight === null && startInFlight === null) {
            await closeOffscreenOnce(stored.meetingId).catch(() => undefined);
          }
        }
      });
    }
    return reply;
  }
  const [latestRecBag, latestState] = await Promise.all([
    chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
    loadStateSafe().catch(() => null),
  ]);
  const latest = readStoredRecording(readStorageProp(latestRecBag, RECORDING_KEY));
  const latestAccount = latestState ? readActiveAccount(latestState) : null;
  if (
    !latest ||
    latest.meetingId !== stored.meetingId ||
    !latestState ||
    !latestAccount ||
    latestAccount.token !== initialAccount.token ||
    latestState.appAddress !== initialState.appAddress ||
    !isVerifiedRecordingScopeActive(latest, latestState) ||
    isPauseInvalidated(epoch, latest.meetingId)
  ) {
    return { ok: false, reason: 'idle' };
  }
  const normalizedElapsedMs = isFiniteNonNegative(reply.elapsedMs) ? normalizeZero(reply.elapsedMs) : recordingElapsedMs(latest);
  const normalizedResumedAt = isFiniteNonNegative(reply.resumedAt) ? normalizeZero(reply.resumedAt) : Date.now();
  const nextRecording: RecordingState = {
    meetingId: latest.meetingId,
    title: latest.title,
    startedAt: latest.startedAt,
    keepVideo: latest.keepVideo,
    micMissing: latest.micMissing,
    ...(latest.videoMissing ? { videoMissing: true } : {}),
    ...(latest.orgId ? { orgId: latest.orgId } : {}),
    ...(latest.address ? { address: latest.address } : {}),
    ...(latest.tokenId ? { tokenId: latest.tokenId } : {}),
    ...(latest.tabId !== undefined ? { tabId: latest.tabId } : {}),
    paused: reply.paused,
    elapsedMs: normalizedElapsedMs,
    ...(!reply.paused ? { resumedAt: normalizedResumedAt } : {}),
  };
  try {
    await chrome.storage.local.set({ [RECORDING_KEY]: nextRecording });
  } catch {
    // Keep in-memory state and toolbar badge consistent with offscreen on transient storage write errors.
  }
  setBoundedMap(activeRecordings, nextRecording.meetingId, nextRecording);
  const postSetState = await loadStateSafe().catch(() => null);
  const postSetAccount = postSetState ? readActiveAccount(postSetState) : null;
  const postSetScopeInvalid =
    postSetState !== null &&
    (!postSetAccount ||
      postSetAccount.token !== initialAccount.token ||
      postSetState.appAddress !== initialState.appAddress ||
      !isVerifiedRecordingScopeActive(nextRecording, postSetState));
  if (postSetState === null || postSetScopeInvalid || isPauseInvalidated(epoch, latest.meetingId)) {
    if (stoppedRecordingIds.has(latest.meetingId)) {
      const currentRec = readStoredRecording(
        readStorageProp(await chrome.storage.local.get(RECORDING_KEY).catch(() => undefined), RECORDING_KEY),
      );
      if (currentRec?.meetingId === latest.meetingId) {
        await removeRecordingKeyWithRetry().catch(() => undefined);
        await setBadge(null).catch(() => undefined);
      }
    } else if (postSetScopeInvalid) {
      void stop();
    }
    return {
      ok: false,
      reason: postSetState === null && !isPauseInvalidated(epoch, latest.meetingId) ? 'error' : 'idle',
    };
  }
  await setBadge(nextRecording, normalizedElapsedMs).catch(() => undefined);
  void syncActiveFloatingBar(nextRecording, normalizedElapsedMs).catch(() => undefined);
  return reply;
}

function stop(): Promise<StopReply> {
  if (!stopInFlight) {
    stopEpoch += 1;
    const myStopEpoch = stopEpoch;
    activeStopEpoch = myStopEpoch;
    stopInFlight = runStop(myStopEpoch).finally(() => {
      if (activeStopEpoch === myStopEpoch) activeStopEpoch = null;
      stopInFlight = null;
    });
  }
  return stopInFlight;
}

async function runStop(myStopEpoch: number): Promise<StopReply> {
  const pendingStart = startInFlight;
  if (pendingStart) {
    await pendingStart.catch(() => undefined);
  }
  const handoffRecording = pendingStopHandoffRecording;
  pendingStopHandoffRecording = null;
  const [storedRecBag, pendingBeforeStop] = await Promise.all([
    chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
    liveNoteQueue.peekPendingCount().catch(() => 0),
  ]);
  const storedExisting = readStoredRecording(readStorageProp(storedRecBag, RECORDING_KEY));
  const existing = storedExisting ?? handoffRecording ?? undefined;
  if (abortedStartStopEpoch === myStopEpoch && !existing) {
    await unmountActiveFloatingBar().catch(() => undefined);
    return { ok: false, reason: 'idle' };
  }
  if (existing && !activeRecordings.has(existing.meetingId)) {
    setBoundedMap(activeRecordings, existing.meetingId, existing);
  }
  if (existing && stoppedRecordingIds.has(existing.meetingId)) {
    return serializeMeetingTerminal(existing.meetingId, async () => {
      const removed = await removeMatchingRecordingKey(existing.meetingId);
      await unmountActiveFloatingBar(existing.tabId).catch(() => undefined);
      await setBadge(null).catch(() => undefined);
      await closeOffscreenOnce(existing.meetingId).catch(() => undefined);
      return removed ? { ok: false, reason: 'idle' } : { ok: false, reason: 'error' };
    });
  }
  // Flush queued live moment markers/notes within a bounded ~4s window BEFORE capture-stop / recordingStopped (#12817).
  if (existing && pendingBeforeStop > 0) {
    await liveNoteQueue
      .flushBeforeStop(existing.meetingId, { timeoutMs: LIVE_NOTE_FLUSH_BEFORE_STOP_MS })
      .catch(() => undefined);
  }
  let reply: StopReply | null = null;
  let sendError: unknown = null;
  try {
    const raw = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'capture-stop' })) as StopReply | undefined;
    if (raw && typeof raw.ok === 'boolean') reply = raw;
  } catch (error) {
    sendError = error;
    reply = null;
  }
  // Keep RECORDING_KEY and offscreen intact until stop/idle is confirmed or no offscreen document exists.
  if (reply === null || (!reply.ok && reply.reason === 'error')) {
    const offscreenOpen = reply === null ? await isOffscreenOpen() : 'unknown';
    const offscreenClosed =
      offscreenOpen === false || (reply === null && offscreenOpen === 'unknown' && isNoReceiverError(sendError));
    if (offscreenClosed) {
      if (existing) {
        recordStoppedRecordingId(existing.meetingId);
        return serializeMeetingTerminal(existing.meetingId, async () => {
          const removed = await removeMatchingRecordingKey(existing.meetingId);
          await setBadge(null).catch(() => undefined);
          return removed ? { ok: false, reason: 'idle' } : { ok: false, reason: 'error' };
        });
      }
      const removed = await removeRecordingKeyWithRetry();
      await setBadge(null).catch(() => undefined);
      return removed ? { ok: false, reason: 'idle' } : { ok: false, reason: 'error' };
    }
    if (handoffRecording && !storedExisting) {
      const handoffScope = pendingStartScopes.get(handoffRecording.meetingId);
      await chrome.storage.local
        .set({
          [RECORDING_KEY]: handoffRecording,
          ...(handoffScope ? { [pendingScopeKey(handoffRecording.meetingId)]: handoffScope } : {}),
        })
        .catch(() => undefined);
    }
    return { ok: false, reason: 'error' };
  }
  if (reply.ok) {
    recordStoppedRecordingId(reply.meetingId);
    if (reply.uploaded) addBoundedSet(uploadedRecordingIds, reply.meetingId);
  }
  if (existing) recordStoppedRecordingId(existing.meetingId);
  const targetMeetingId = reply.ok ? reply.meetingId : existing?.meetingId;
  const finalizeStop = async (): Promise<StopReply> => {
    const cachedRecording =
      (targetMeetingId ? activeRecordings.get(targetMeetingId) : undefined) ??
      (existing && (!targetMeetingId || existing.meetingId === targetMeetingId) ? existing : undefined);
    let currentRec: RecordingState | undefined;
    let currentRecReadOk = true;
    let hasStoredKey = false;
    try {
      const rawCurrent = readStorageProp(await chrome.storage.local.get(RECORDING_KEY), RECORDING_KEY);
      hasStoredKey = rawCurrent !== undefined;
      currentRec = readStoredRecording(rawCurrent);
    } catch {
      currentRecReadOk = false;
    }
    const shouldRemoveRecording =
      !currentRecReadOk ||
      (hasStoredKey && currentRec === undefined) ||
      (currentRec !== undefined &&
        (!targetMeetingId ||
          currentRec.meetingId === targetMeetingId ||
          (existing !== undefined && currentRec.meetingId === existing.meetingId)));
    const recordRecentPromise =
      reply.ok && reply.uploaded && cachedRecording && cachedRecording.meetingId === reply.meetingId
        ? recordUploadedRecentMeetingOnce({
            meetingId: reply.meetingId,
            title: cachedRecording.title,
            recordedAtMs: Date.now(),
            recording: cachedRecording,
          }).catch(() => undefined)
        : null;
    const persistHandoffScopePromise =
      reply.ok && !reply.uploaded && handoffRecording && handoffRecording.meetingId === reply.meetingId
        ? (() => {
            const handoffScope = pendingStartScopes.get(reply.meetingId);
            return handoffScope
              ? chrome.storage.local.set({ [pendingScopeKey(reply.meetingId)]: handoffScope }).catch(() => undefined)
              : null;
          })()
        : null;
    // Remove RECORDING_KEY before setBadge(null) invokes refreshLiveMeetingBadge() so it never reads the stale key and bails out.
    const removeAndRefreshBadge = (shouldRemoveRecording ? removeRecordingKeyWithRetry() : Promise.resolve(true))
      .catch(() => false)
      .then(async (removed) => {
        await setBadge(null).catch(() => undefined);
        return removed;
      });
    const [removeResult] = await Promise.allSettled([
      removeAndRefreshBadge,
      unmountActiveFloatingBar(cachedRecording?.tabId ?? existing?.tabId),
      closeOffscreenOnce(targetMeetingId),
      ...(reply.ok && reply.uploaded ? [chrome.storage.local.remove(pendingScopeKey(reply.meetingId))] : []),
      ...(persistHandoffScopePromise ? [persistHandoffScopePromise] : []),
      ...(recordRecentPromise ? [recordRecentPromise] : []),
    ]);
    if (reply.ok && !reply.uploaded) {
      void pendingUploadQueue.trigger('post_stop');
    }
    if (reply.ok) return reply;
    return removeResult.status === 'fulfilled' && removeResult.value ? reply : { ok: false, reason: 'error' };
  };
  return targetMeetingId ? serializeMeetingTerminal(targetMeetingId, finalizeStop) : finalizeStop();
}

chrome.runtime.onMessage.addListener((raw, sender, respond) => {
  // Only this extension's own pages and the offscreen document speak to the worker.
  if (!isOwnSender(sender, chrome.runtime.id)) return undefined;
  if (!isPlainObject(raw)) return undefined;
  const msgType = readStorageProp(raw, 'type');
  if (msgType === 'upload-keepalive') {
    // Keepalive ping from the offscreen document while a long recording is uploading after tab_closed or Stop (#13393).
    if (readOwnProp(sender, 'tab') !== undefined) {
      safeRespond(respond, { ok: false });
      return undefined;
    }
    safeRespond(respond, { ok: true });
    return undefined;
  }
  if (msgType === 'pending-upload:status') {
    if (readOwnProp(sender, 'tab') !== undefined) {
      safeRespond(respond, { ok: false, handled: true, snapshot: EMPTY_PENDING_UPLOAD_SNAPSHOT } satisfies PendingUploadActionReply);
      return undefined;
    }
    safeRespond(respond, { ok: true, handled: true, snapshot: pendingUploadQueue.getSnapshot() } satisfies PendingUploadStatusReply);
    return undefined;
  }
  if (msgType === 'pending-upload:trigger') {
    if (readOwnProp(sender, 'tab') !== undefined) {
      safeRespond(respond, { ok: false, handled: true, snapshot: EMPTY_PENDING_UPLOAD_SNAPSHOT } satisfies PendingUploadActionReply);
      return undefined;
    }
    const rawReason = readStorageProp(raw, 'reason');
    const reason: PendingUploadTriggerReason =
      rawReason === 'online' || rawReason === 'popup_open' || rawReason === 'startup' ? rawReason : 'popup_open';
    void reconcileStaleRecording()
      .catch(() => undefined)
      .then(() => pendingUploadQueue.trigger(reason))
      .then(
        (snapshot) => safeRespond(respond, { ok: true, handled: true, snapshot } satisfies PendingUploadStatusReply),
        () => safeRespond(respond, { ok: false, handled: true, snapshot: pendingUploadQueue.getSnapshot() } satisfies PendingUploadActionReply),
      );
    return true;
  }
  if (msgType === 'pending-upload:retry-one') {
    if (readOwnProp(sender, 'tab') !== undefined) {
      safeRespond(respond, { ok: false, handled: true, snapshot: EMPTY_PENDING_UPLOAD_SNAPSHOT } satisfies PendingUploadActionReply);
      return undefined;
    }
    const recordingId = cleanStoredIdentifier(readStorageProp(raw, 'id'));
    if (!recordingId) {
      safeRespond(respond, { ok: false, handled: true, snapshot: pendingUploadQueue.getSnapshot() } satisfies PendingUploadActionReply);
      return undefined;
    }
    void pendingUploadQueue.retryOne(recordingId).then(
      (snapshot) => safeRespond(respond, { ok: true, handled: true, snapshot } satisfies PendingUploadActionReply),
      () => safeRespond(respond, { ok: false, handled: true, snapshot: pendingUploadQueue.getSnapshot() } satisfies PendingUploadActionReply),
    );
    return true;
  }
  if (msgType === 'pending-upload:cancel') {
    if (readOwnProp(sender, 'tab') !== undefined) {
      safeRespond(respond, { ok: false, handled: true, snapshot: EMPTY_PENDING_UPLOAD_SNAPSHOT } satisfies PendingUploadActionReply);
      return undefined;
    }
    const recordingId = cleanStoredIdentifier(readStorageProp(raw, 'id'));
    if (!recordingId) {
      safeRespond(respond, { ok: false, handled: true, snapshot: pendingUploadQueue.getSnapshot() } satisfies PendingUploadActionReply);
      return undefined;
    }
    void pendingUploadQueue.cancelRecording(recordingId).then(
      (snapshot) => safeRespond(respond, { ok: true, handled: true, snapshot } satisfies PendingUploadActionReply),
      () => safeRespond(respond, { ok: false, handled: true, snapshot: pendingUploadQueue.getSnapshot() } satisfies PendingUploadActionReply),
    );
    return true;
  }
  if (msgType === 'tick') {
    // A tick whose time is not a finite number is dropped: the badge keeps its last value.
    const tick = parseTick(raw);
    if (!tick || stopInFlight) return undefined;
    const gen = badgeGeneration;
    const epoch = stopEpoch;
    void Promise.all([
      chrome.storage.local.get(RECORDING_KEY),
      loadStateSafe().catch(() => null),
    ])
      .then(async ([stored, currentState]) => {
        if (stopInFlight || epoch !== stopEpoch || gen !== badgeGeneration) return;
        const storedState = readStoredRecording(readStorageProp(stored, RECORDING_KEY));
        if (!storedState) return;
        const state = activeRecordings.get(storedState.meetingId) ?? storedState;
        if (state.paused === true || stoppedRecordingIds.has(state.meetingId)) return;
        if (!currentState || !isScopeActiveInState(state, currentState)) return;
        await setBadge(state, tick.elapsedMs);
        void syncActiveFloatingBar(state, tick.elapsedMs).catch(() => undefined);
      })
      .catch(() => undefined);
    return undefined;
  }
  if (msgType === 'live-note:enqueue') {
    // Popup-only live-note enqueue path: reject messages coming from any tab context.
    if (readOwnProp(sender, 'tab') !== undefined) {
      safeRespond(respond, { ok: false, handled: true, code: 'INVALID', pendingCount: 0 } satisfies LiveNoteEnqueueReply);
      return undefined;
    }
    void (async (): Promise<LiveNoteEnqueueReply> => {
      const meetingId = cleanStoredIdentifier(readStorageProp(raw, 'meetingId'));
      const rawElapsed = readStorageProp(raw, 'elapsedSeconds');
      const isBookmark = readStorageProp(raw, 'isBookmark') === true;
      const rawText = readStorageProp(raw, 'text');
      const text = isBookmark ? undefined : typeof rawText === 'string' ? cleanQuickNoteText(rawText) : '';
      if (!meetingId || !isFiniteNonNegative(rawElapsed) || (!isBookmark && !text)) {
        return { ok: false, handled: true, code: 'INVALID', pendingCount: await liveNoteQueue.peekPendingCount() };
      }
      const [recBag, state] = await Promise.all([
        chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
        loadStateSafe().catch(() => null),
      ]);
      const rec = readStoredRecording(readStorageProp(recBag, RECORDING_KEY));
      if (
        !rec ||
        !state ||
        stoppedRecordingIds.has(rec.meetingId) ||
        rec.meetingId.toLowerCase() !== meetingId.toLowerCase() ||
        !isVerifiedRecordingScopeActive(rec, state) ||
        !rec.orgId ||
        !rec.address ||
        !rec.tokenId
      ) {
        return { ok: false, handled: true, code: 'IDLE', pendingCount: 0 };
      }
      const elapsedSeconds = Math.min(LIVE_NOTE_ELAPSED_MAX, Math.floor(rawElapsed));
      const res = await liveNoteQueue.enqueue({
        meetingId: rec.meetingId,
        scope: { orgId: rec.orgId, address: rec.address, tokenId: rec.tokenId },
        elapsedSeconds,
        ...(!isBookmark && text !== undefined ? { text } : {}),
        isBookmark,
      });
      return res.ok ? { ...res, handled: true } : { ...res, handled: true };
    })().then(
      (res) => safeRespond(respond, res),
      () => safeRespond(respond, { ok: false, handled: true, code: 'FAILED', pendingCount: 0 } satisfies LiveNoteEnqueueReply),
    );
    return true;
  }
  if (msgType === 'live-note:queue-status') {
    if (readOwnProp(sender, 'tab') !== undefined) {
      safeRespond(respond, { ok: false, handled: true, pendingCount: 0, syncState: 'idle' });
      return undefined;
    }
    const meetingId = cleanStoredIdentifier(readStorageProp(raw, 'meetingId'));
    void liveNoteQueue.getStatus(meetingId).then(
      (status) => safeRespond(respond, { ok: true, handled: true, ...status }),
      () => safeRespond(respond, { ok: false, handled: true, pendingCount: 0, syncState: 'idle' }),
    );
    return true;
  }
  if (typeof msgType === 'string' && msgType.startsWith('pre-record-prompt:')) {
    const action = parsePreRecordPromptMessage(raw);
    if (!action) {
      safeRespond(respond, { ok: false, code: 'INVALID' });
      return undefined;
    }
    const senderTab = readOwnProp(sender, 'tab');
    const senderTabId = validTabId(readOwnProp(senderTab, 'id'));
    const senderTabUrl = readOwnProp(senderTab, 'url');
    const senderFrameId = readOwnProp(sender, 'frameId');
    if (senderTabId === undefined || (senderFrameId !== undefined && senderFrameId !== 0)) {
      safeRespond(respond, { ok: false, code: 'UNAUTHORIZED' });
      return undefined;
    }
    void (async () => {
      let tabUrl: string | undefined = typeof senderTabUrl === 'string' ? senderTabUrl : undefined;
      if (tabUrl === undefined && typeof chrome.tabs?.get === 'function') {
        const fetchedTab = await chrome.tabs.get(senderTabId).catch(() => null);
        tabUrl = typeof fetchedTab?.url === 'string' ? fetchedTab.url : undefined;
      }
      const detected = detectActiveMeetingTab(tabUrl ? { url: tabUrl } : null);
      if (!detected) {
        return { ok: false, code: 'UNAUTHORIZED' };
      }
      const callKey = preRecordCallSessionKey(detected, tabUrl);
      if (action.type === 'pre-record-prompt:dismiss') {
        await removePromptedTabIds(chrome.storage?.session, [senderTabId], promptedTabIds);
        await markPreRecordPromptDismissed(chrome.storage?.session, senderTabId, callKey, preRecordDismissedFallback);
        return { ok: true };
      }
      const [recBag, state] = await Promise.all([
        chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
        loadStateSafe().catch(() => null),
      ]);
      if (
        !state ||
        !isMeetingsEnabled(state) ||
        readActiveAccount(state) === null ||
        readStoredRecording(readStorageProp(recBag, RECORDING_KEY))
      ) {
        await unmountPreRecordPrompts(senderTabId, true);
        return { ok: false, opened: false, code: 'UNAUTHORIZED' };
      }
      // Never call chrome.action.openPopup() or start recording from a tab message: in Chromium MV3,
      // openPopup() does NOT grant activeTab/tabCapture invocation, so tabCapture.getMediaStreamId fails
      // after consent. Always direct the user to click the Ludy toolbar icon (real user invocation).
      return { ok: true, opened: false };
    })().then(
      (res) => safeRespond(respond, res),
      () => safeRespond(respond, { ok: false, opened: false, code: 'FAILED' }),
    );
    return true;
  }
  if (typeof msgType === 'string' && msgType.startsWith('floating-bar:')) {
    const action = parseFloatingBarMessage(raw);
    if (!action) {
      safeRespond(respond, { ok: false, code: 'INVALID' });
      return undefined;
    }
    const senderTab = readOwnProp(sender, 'tab');
    const senderTabId = validTabId(readOwnProp(senderTab, 'id'));
    const senderTabUrl = readOwnProp(senderTab, 'url');
    const senderFrameId = readOwnProp(sender, 'frameId');
    if (senderTabId === undefined || (senderFrameId !== undefined && senderFrameId !== 0)) {
      safeRespond(respond, { ok: false, code: 'UNAUTHORIZED' });
      return undefined;
    }
    void (async () => {
      const [recBag, state] = await Promise.all([
        chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
        loadStateSafe().catch(() => null),
      ]);
      const rec = readStoredRecording(readStorageProp(recBag, RECORDING_KEY));
      if (rec?.tabId !== undefined) activeRecordingTabId = rec.tabId;
      // Require an explicit persisted tabId on the active recording; never fall back to a stale in-memory tabId.
      const expectedTabId = rec?.tabId;
      if (
        !rec ||
        !state ||
        expectedTabId === undefined ||
        senderTabId !== expectedTabId ||
        stoppedRecordingIds.has(rec.meetingId) ||
        !isVerifiedRecordingScopeActive(rec, state) ||
        !rec.orgId ||
        !rec.address ||
        !rec.tokenId
      ) {
        return { ok: false, code: 'UNAUTHORIZED' };
      }
      if (typeof senderTabUrl === 'string' && !detectActiveMeetingTab({ url: senderTabUrl })) {
        return { ok: false, code: 'UNAUTHORIZED' };
      }
      if (action.type === 'floating-bar:pause') {
        const res = await setPaused(true);
        return { ok: res.ok };
      }
      if (action.type === 'floating-bar:resume') {
        const res = await setPaused(false);
        return { ok: res.ok };
      }
      if (action.type === 'floating-bar:stop') {
        const res = await stop();
        return { ok: res.ok };
      }
      if (action.type === 'floating-bar:sync-request') {
        await syncActiveFloatingBar(rec);
        return { ok: true };
      }
      const elapsedSeconds =
        action.elapsedSeconds !== undefined
          ? action.elapsedSeconds
          : Math.min(LIVE_NOTE_ELAPSED_MAX, Math.max(0, Math.floor(recordingElapsedMs(rec) / 1000)));
      const text =
        action.type === 'floating-bar:marker'
          ? formatMomentBookmarkPayload(action.tagId, extensionLang())
          : action.text;
      const queued = await liveNoteQueue.enqueue({
        meetingId: rec.meetingId,
        scope: { orgId: rec.orgId, address: rec.address, tokenId: rec.tokenId },
        elapsedSeconds,
        text,
        isBookmark: false,
      });
      return queued.ok
        ? { ok: true, status: queued.status, pendingCount: queued.pendingCount }
        : { ok: false, code: queued.code, pendingCount: queued.pendingCount };
    })().then(
      (res) => safeRespond(respond, res),
      () => safeRespond(respond, { ok: false, code: 'FAILED' }),
    );
    return true;
  }
  if (msgType === 'pause') {
    void setPaused(true).then(
      (res) => safeRespond(respond, res),
      () => safeRespond(respond, { ok: false, reason: 'error' } satisfies PauseReply),
    );
    return true;
  }
  if (msgType === 'resume') {
    void setPaused(false).then(
      (res) => safeRespond(respond, res),
      () => safeRespond(respond, { ok: false, reason: 'error' } satisfies PauseReply),
    );
    return true;
  }
  if (msgType === 'lost') {
    const lost = parseLost(raw);
    if (!lost) return undefined;
    // Works even if the member clicked Stop while the saved part was uploading: the notice is about the recording that ended by itself.
    void markLost({ meetingId: lost.meetingId, title: lost.title, reason: lost.reason, at: Date.now(), uploaded: lost.uploaded }).then(
      () => safeRespond(respond, { ok: true }),
      () => safeRespond(respond, { ok: false }),
    );
    return true;
  }
  if (msgType === 'start') {
    const request = parseStartRequest(raw);
    if (!request) {
      safeRespond(respond, { ok: false, reason: 'invalid' } satisfies StartReply);
      return undefined;
    }
    void startLocked(request).then(
      (res) => safeRespond(respond, res),
      () => safeRespond(respond, { ok: false, reason: 'setup' } satisfies StartReply),
    );
    return true;
  }
  if (msgType === 'stop') {
    void stop().then(
      (res) => safeRespond(respond, res),
      () => safeRespond(respond, { ok: false, reason: 'error' } satisfies StopReply),
    );
    return true;
  }
  return undefined;
});

chrome.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
  const updatedUrl = typeof changeInfo.url === 'string' ? changeInfo.url : undefined;
  if (changeInfo.status === 'loading' || updatedUrl !== undefined) {
    // Always invalidate the title-skip cache so reload or Call A -> Call B runs a fresh check.
    // Only drop mounted-tab tracking on a full reload (status === 'loading') or navigation to a non-meeting URL,
    // so a same-document URL change in a background call tab never orphans its live prompt.
    promptTitleSkipCallKeys.delete(tabId);
    if (updatedUrl !== undefined && !detectActiveMeetingTab({ url: updatedUrl })) {
      void unmountPreRecordPrompts(tabId);
    } else if (changeInfo.status === 'loading') {
      promptedTabIds.delete(tabId);
      void removePromptedTabIds(chrome.storage?.session, [tabId], promptedTabIds).catch(() => undefined);
    }
  }
  if (tab?.active !== false && (changeInfo.url !== undefined || changeInfo.status === 'complete' || changeInfo.title !== undefined)) {
    const titleOnly = changeInfo.url === undefined && changeInfo.status !== 'complete';
    void refreshLiveMeetingBadge({ titleOnly });
  }
  if (
    (changeInfo.status === 'complete' || changeInfo.url !== undefined) &&
    (activeRecordingTabId === null || tabId === activeRecordingTabId)
  ) {
    void Promise.all([
      chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
      loadStateSafe().catch(() => null),
    ]).then(([recBag, state]) => {
      const rec = readStoredRecording(readStorageProp(recBag, RECORDING_KEY));
      const expectedTabId = rec?.tabId ?? activeRecordingTabId;
      if (expectedTabId !== tabId) return;
      if (rec?.tabId !== undefined) activeRecordingTabId = rec.tabId;
      if (!rec || !state || !isVerifiedRecordingScopeActive(rec, state) || stoppedRecordingIds.has(rec.meetingId)) {
        void unmountActiveFloatingBar(tabId);
        return;
      }
      const url = typeof tab?.url === 'string' ? tab.url : changeInfo.url;
      if (typeof url === 'string' && !detectActiveMeetingTab({ url })) {
        void unmountFloatingBarFromTab(tabId, floatingBarApis());
        return;
      }
      if (changeInfo.status === 'complete') {
        void mountActiveFloatingBar(rec, url).catch(() => undefined);
      }
    });
  }
});

chrome.tabs?.onRemoved?.addListener((tabId) => {
  promptTitleSkipCallKeys.delete(tabId);
  preRecordTabGens.delete(tabId);
  void removePromptedTabIds(chrome.storage?.session, [tabId], promptedTabIds).catch(() => undefined);
  void clearPreRecordPromptDismissedForTab(chrome.storage?.session, tabId, preRecordDismissedFallback).catch(() => undefined);
  const wasActiveRecordingTab = activeRecordingTabId !== null && tabId === activeRecordingTabId;
  if (wasActiveRecordingTab) {
    activeRecordingTabId = null;
  }
  // Never close offscreen when the recorded tab closes: offscreen handles tab_closed via track.onended and uploads the saved
  // chunks. If offscreen already died unexpectedly, reconcile stale recording state and drain IndexedDB automatically (#13393).
  void chrome.storage.local
    .get(RECORDING_KEY)
    .then(async (bag) => {
      const rec = readStoredRecording(readStorageProp(bag, RECORDING_KEY));
      if (!rec || rec.tabId !== tabId) return;
      if (stopInFlight !== null || stoppedRecordingIds.has(rec.meetingId)) return;
      if (await isOffscreenCaptureLive()) return;
      const outcome = await reconcileStaleRecording();
      if (outcome === 'cleared') {
        void pendingUploadQueue.trigger('post_stop');
      }
    })
    .catch(() => undefined);
});

chrome.tabs?.onActivated?.addListener(() => {
  void refreshLiveMeetingBadge();
});

chrome.windows?.onFocusChanged?.addListener((windowId) => {
  const none = chrome.windows?.WINDOW_ID_NONE ?? -1;
  if (windowId !== none) void refreshLiveMeetingBadge();
});

chrome.permissions?.onAdded?.addListener(() => {
  void refreshLiveMeetingBadge();
});

chrome.permissions?.onRemoved?.addListener((removed) => {
  void refreshLiveMeetingBadge();
  const droppedScripting = Array.isArray(removed?.permissions) && removed.permissions.includes('scripting');
  const droppedOrigins = Array.isArray(removed?.origins) && removed.origins.length > 0;
  if (droppedScripting || droppedOrigins) {
    void unmountActiveFloatingBar();
    void unmountPreRecordPrompts();
  }
});

async function stopIfStoredRecordingInvalidated(
  seq: number,
  observedStartSeq: number,
  forceInvalidated = false,
  forceInFlightInvalidated = forceInvalidated,
): Promise<void> {
  if (seq !== stateChangeSeq || stopInFlight !== null) return;
  const [storedRecBag, state] = await Promise.all([
    chrome.storage.local.get(RECORDING_KEY).catch(() => undefined),
    loadStateSafe().catch(() => null),
  ]);
  if (seq !== stateChangeSeq || stopInFlight !== null) return;
  const effectiveForce = forceInvalidated && observedStartSeq === startSeq;
  const effectiveForceInFlight = forceInFlightInvalidated && observedStartSeq === startSeq;
  const storedRec = readStoredRecording(readStorageProp(storedRecBag, RECORDING_KEY));
  const hasInvalidatedStart =
    inFlightStartScope !== null &&
    (effectiveForceInFlight || (state !== null && !isScopeActiveInState(inFlightStartScope, state)));
  const hasInvalidatedActive = [...activeRecordings.entries()].some(
    ([id, rec]) => !stoppedRecordingIds.has(id) && (effectiveForce || (state !== null && !isScopeActiveInState(rec, state))),
  );
  const hasInvalidatedStored =
    storedRec !== undefined &&
    !stoppedRecordingIds.has(storedRec.meetingId) &&
    (effectiveForce || (state !== null && !isScopeActiveInState(storedRec, state)));
  if (hasInvalidatedStart || hasInvalidatedActive || hasInvalidatedStored) {
    void stop();
  }
}

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== 'local' || typeof changes !== 'object' || changes === null || Array.isArray(changes)) return;
  const hasStateChange = Object.hasOwn(changes, STATE_KEY);
  const hasRecordingChange = Object.hasOwn(changes, RECORDING_KEY);
  const hasLostChange = Object.hasOwn(changes, LOST_KEY);
  const hasPreRecordPromptChange = Object.hasOwn(changes, PRE_RECORD_PROMPT_ENABLED_KEY);
  let shouldClearLiveNotes = false;
  let pendingQueueNeedsReset = false;
  let pendingQueueCanStart = false;
  if (hasStateChange) {
    stateChangeSeq += 1;
    const seq = stateChangeSeq;
    const observedStartSeq = startSeq;
    const stateChange = readOwnProp(changes, STATE_KEY);
    const oldRaw = readOwnProp(stateChange, 'oldValue');
    const hasNewValue = isPlainObject(stateChange) && Object.hasOwn(stateChange, 'newValue');
    const newRaw = readOwnProp(stateChange, 'newValue');
    const oldState = readState(oldRaw);
    const newState = readState(newRaw);
    const oldAccount = readActiveAccount(oldState);
    const newAccount = readActiveAccount(newState);
    const oldAddresses = readRawStateAddresses(oldRaw);
    const newAddresses = readRawStateAddresses(newRaw);
    const rawAddressChanged =
      (oldAddresses.apiAddress !== undefined &&
        newAddresses.apiAddress !== undefined &&
        oldAddresses.apiAddress !== newAddresses.apiAddress) ||
      (oldAddresses.appAddress !== undefined &&
        newAddresses.appAddress !== undefined &&
        oldAddresses.appAddress !== newAddresses.appAddress);
    const tokenChanged = oldAccount !== null && newAccount !== null && oldAccount.token !== newAccount.token;
    const tokenRotated =
      tokenChanged ||
      (oldAccount !== null &&
        newAccount !== null &&
        oldAccount.tokenId !== undefined &&
        newAccount.tokenId !== undefined &&
        oldAccount.tokenId !== newAccount.tokenId);
    const orgSwitched = oldState.activeOrg !== null && oldState.activeOrg !== newState.activeOrg;
    if (
      !newAccount ||
      oldState.activeOrg !== newState.activeOrg ||
      oldState.apiAddress !== newState.apiAddress ||
      oldState.appAddress !== newState.appAddress ||
      rawAddressChanged ||
      tokenRotated
    ) {
      shouldClearLiveNotes = true;
    }
    const meetingsEnabledNow = isMeetingsEnabled(newState);
    pendingQueueNeedsReset = shouldClearLiveNotes || !meetingsEnabledNow;
    pendingQueueCanStart = newAccount !== null && meetingsEnabledNow;
    const forceStopOnScopeChange = rawAddressChanged || tokenRotated || orgSwitched;
    const forceStopInFlight = rawAddressChanged || tokenChanged;
    if (hasNewValue) {
      const hasInvalidatedInMemory =
        (inFlightStartScope !== null && (forceStopInFlight || !isScopeActiveInState(inFlightStartScope, newState))) ||
        [...activeRecordings.entries()].some(
          ([id, rec]) => !stoppedRecordingIds.has(id) && (forceStopOnScopeChange || !isScopeActiveInState(rec, newState)),
        );
      if (hasInvalidatedInMemory) {
        void stop();
      } else {
        void stopIfStoredRecordingInvalidated(seq, observedStartSeq, forceStopOnScopeChange, forceStopInFlight);
      }
    } else {
      void stopIfStoredRecordingInvalidated(seq, observedStartSeq, forceStopOnScopeChange, forceStopInFlight);
    }
  }
  let oldRecTabId: number | undefined;
  if (hasRecordingChange) {
    const recordingChange = readOwnProp(changes, RECORDING_KEY);
    oldRecTabId = readStoredRecording(readOwnProp(recordingChange, 'oldValue'))?.tabId;
    if (readStoredRecording(readOwnProp(recordingChange, 'newValue')) === undefined) {
      shouldClearLiveNotes = true;
    }
  }
  if (hasStateChange) {
    if (pendingQueueNeedsReset) {
      void pendingUploadQueue
        .resetForScopeChange()
        .then(() => {
          if (pendingQueueCanStart) void pendingUploadQueue.trigger('startup');
        })
        .catch(() => undefined);
    } else if (pendingQueueCanStart) {
      void pendingUploadQueue.trigger('startup');
    }
  }
  if (shouldClearLiveNotes) {
    void safeClearSessionLiveNotes();
    void safeWipeLiveNoteQueue();
    void unmountActiveFloatingBar(oldRecTabId);
    void unmountPreRecordPrompts();
  }
  if (hasPreRecordPromptChange) {
    const promptChange = readOwnProp(changes, PRE_RECORD_PROMPT_ENABLED_KEY);
    if (!readPreRecordPromptEnabled(readOwnProp(promptChange, 'newValue'))) {
      void unmountPreRecordPrompts();
    } else if (typeof chrome.tabs?.query === 'function') {
      void refreshLiveMeetingBadge();
    }
  }
  if (hasRecordingChange || hasLostChange || hasStateChange) {
    if (typeof chrome.tabs?.query === 'function') {
      void refreshLiveMeetingBadge();
    } else if (hasLostChange || hasStateChange) {
      void refreshIdleBadgeWithoutTabs();
    }
  }
});

if (typeof chrome.tabs?.query === 'function') {
  void refreshLiveMeetingBadge();
}

chrome.runtime.onStartup?.addListener(() => {
  void reconcileStaleRecording()
    .catch(() => undefined)
    .then(() => pendingUploadQueue.trigger('startup'))
    .catch(() => undefined);
});

chrome.runtime.onInstalled?.addListener(() => {
  void reconcileStaleRecording()
    .catch(() => undefined)
    .then(() => pendingUploadQueue.trigger('startup'))
    .catch(() => undefined);
});

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('online', () => {
    void pendingUploadQueue.trigger('online');
  });
}

void pendingUploadQueue.trigger('startup');

