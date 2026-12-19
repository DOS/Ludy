// SPDX-License-Identifier: AGPL-3.0-only
// The background worker: the only code that starts a recording (the popup also reads the stored token, for its own calls
// to the configured address; the offscreen document gets it from here for one recording). It starts nothing by itself:
// a recording begins only from the popup's message after the member's click, checks the consent gate and the browser
// permissions again, and has the offscreen document capture the one tab the member clicked.
import { consentBlocker, type ConsentMethod } from './consent.ts';
import { activeAccount, loadState, readState, saveState } from './state.ts';
import { recordRecentMeeting, recentMeetingsAccountKey } from './recent-meetings.ts';
import { clearSessionLiveNotes } from './live-notes-session.ts';
import {
  isOwnSender,
  LOST_KEY,
  parseLost,
  parseStartRequest,
  parseTick,
  pendingScopeKey,
  readPendingScope,
  RECORDING_KEY,
  recordingElapsedMs,
  type CaptureStart,
  type LostState,
  type PauseReply,
  type RecordingScope,
  type RecordingState,
  type StartReply,
  type StartRequest,
  type StopReply,
} from './messages.ts';
import { createClient, LudyError } from './api.ts';
import { formatClock } from '@ludy/meeting-recorder';
import { T } from './strings.ts';
import { detectActiveMeetingTab, meetingPlatformLabel } from './meeting-detect.ts';

const OFFSCREEN_PATH = 'offscreen.html';
const OFFSCREEN_REASONS = ['USER_MEDIA', 'AUDIO_PLAYBACK'];
const OFFSCREEN_JUSTIFICATION = 'Ghi âm tab họp và micro khi người dùng bấm ghi';
const OFFSCREEN_COLD_START_DELAYS_MS = [100, 200, 300, 400, 500] as const;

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

async function sendCaptureStartToOffscreen(message: CaptureStart): Promise<StartReply> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= OFFSCREEN_COLD_START_DELAYS_MS.length; attempt += 1) {
    try {
      const reply = (await chrome.runtime.sendMessage(message)) as StartReply | undefined;
      if (reply && typeof reply.ok === 'boolean') return reply;
      return { ok: false, reason: 'setup' };
    } catch (error) {
      if (!isNoReceiverError(error) || attempt === OFFSCREEN_COLD_START_DELAYS_MS.length) {
        throw error;
      }
      lastError = error;
      await new Promise<void>((resolve) => setTimeout(resolve, OFFSCREEN_COLD_START_DELAYS_MS[attempt]));
    }
  }
  throw lastError;
}

let badgeGeneration = 0;
let liveRefreshSeq = 0;
let stopEpoch = 0;
const MAX_TRACKED_RECORDING_IDS = 32;
const stoppedRecordingIds = new Set<string>();
const closedOffscreenIds = new Set<string>();
const recordedRecentMeetingIds = new Set<string>();
const uploadedRecordingIds = new Set<string>();
const pendingStartScopes = new Map<string, RecordingScope>();
const activeRecordings = new Map<string, RecordingState>();
const terminalQueues = new Map<string, Promise<void>>();
let inFlightStartScope: RecordingScope | null = null;
const START_NETWORK_TIMEOUT_MS = 3_000;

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
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.meetingId !== 'string') return undefined;
  const meetingId = r.meetingId.trim();
  if (meetingId === '' || typeof r.title !== 'string') return undefined;
  if (typeof r.startedAt !== 'number' || !Number.isFinite(r.startedAt) || r.startedAt < 0) return undefined;
  return {
    meetingId,
    title: r.title,
    startedAt: r.startedAt,
    keepVideo: r.keepVideo === true,
    micMissing: r.micMissing === true,
    ...(r.videoMissing === true ? { videoMissing: true } : {}),
    ...(typeof r.orgId === 'string' && r.orgId.trim() !== '' ? { orgId: r.orgId.trim() } : {}),
    ...(typeof r.address === 'string' && r.address.trim() !== '' ? { address: r.address.trim() } : {}),
    ...(typeof r.tokenId === 'string' && r.tokenId.trim() !== '' ? { tokenId: r.tokenId.trim() } : {}),
    ...(typeof r.paused === 'boolean' ? { paused: r.paused } : {}),
    ...(typeof r.elapsedMs === 'number' && Number.isFinite(r.elapsedMs) && r.elapsedMs >= 0 ? { elapsedMs: r.elapsedMs } : {}),
    ...(typeof r.resumedAt === 'number' && Number.isFinite(r.resumedAt) && r.resumedAt >= 0 ? { resumedAt: r.resumedAt } : {}),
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
    const raw = (await chrome.storage.local.get(RECORDING_KEY))[RECORDING_KEY];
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
  orgId?: string | undefined;
  address?: string | undefined;
  tokenId?: string | undefined;
  recording?: RecordingState | undefined;
  state?: Awaited<ReturnType<typeof loadState>> | undefined;
}): Promise<void> {
  if (recordedRecentMeetingIds.has(input.meetingId)) return;
  const state = input.state ?? (await loadState(chrome.storage.local));
  const orgId = input.orgId ?? input.recording?.orgId;
  const tokenId = input.tokenId ?? input.recording?.tokenId;
  const address = input.address ?? input.recording?.address ?? state.apiAddress;
  const matchingAccount = orgId ? state.accounts[orgId] : undefined;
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
    input.recording && input.recording.meetingId === input.meetingId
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
  await chrome.action.setBadgeText({ text: '!' });
  if (gen !== badgeGeneration) return;
  await chrome.action.setBadgeBackgroundColor?.({ color: '#b54708' });
  if (gen !== badgeGeneration) return;
  await chrome.action.setTitle({ title: T.lostTitle });
}

async function setBadge(state: RecordingState | null, elapsedMs?: number): Promise<void> {
  const gen = ++badgeGeneration;
  if (!state) {
    const stored = await chrome.storage.local.get(LOST_KEY).catch(() => ({}) as Record<string, unknown>);
    if (gen !== badgeGeneration) return;
    if (stored[LOST_KEY]) {
      await applyLostBadge(gen);
      return;
    }
    await chrome.action.setBadgeText({ text: '' });
    if (gen !== badgeGeneration) return;
    await chrome.action.setTitle({ title: 'Ludy' });
    if (gen !== badgeGeneration) return;
    if (typeof chrome.tabs?.query === 'function') {
      void refreshLiveMeetingBadge();
    }
    return;
  }
  const shownMs = elapsedMs ?? recordingElapsedMs(state);
  if (state.paused === true) {
    await chrome.action.setBadgeText({ text: '||' });
    if (gen !== badgeGeneration) return;
    await chrome.action.setBadgeBackgroundColor?.({ color: '#d97706' });
    if (gen !== badgeGeneration) return;
    await chrome.action.setTitle({ title: `${T.pausedTitle} (${formatClock(shownMs)})` });
    return;
  }
  await chrome.action.setBadgeText({ text: 'REC' });
  if (gen !== badgeGeneration) return;
  await chrome.action.setBadgeBackgroundColor?.({ color: '#d92d20' });
  if (gen !== badgeGeneration) return;
  // Keep global badge tooltip title-free so switching accounts never exposes a recording title across members/orgs.
  await chrome.action.setTitle({ title: `${T.recordingTitle} (${formatClock(shownMs)})` });
}

async function refreshLiveMeetingBadge(): Promise<void> {
  if (typeof chrome.tabs?.query !== 'function' || typeof chrome.action?.setBadgeText !== 'function') return;
  const baseGen = badgeGeneration;
  const seq = ++liveRefreshSeq;
  try {
    let stored: Record<string, unknown>;
    try {
      stored = await chrome.storage.local.get([RECORDING_KEY, LOST_KEY, 'ludy-extension-state']);
    } catch {
      return;
    }
    if (baseGen !== badgeGeneration || seq !== liveRefreshSeq) return;
    if (readStoredRecording(stored[RECORDING_KEY]) || stored[LOST_KEY]) return;

    const state = readState(stored['ludy-extension-state']);
    if (state.enabled.meetings !== true || activeAccount(state) === null) {
      await chrome.action.setBadgeText({ text: '' }).catch(() => undefined);
      if (baseGen !== badgeGeneration || seq !== liveRefreshSeq) return;
      await chrome.action.setTitle?.({ title: 'Ludy' }).catch(() => undefined);
      return;
    }

    let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    if (tabs.length === 0) {
      tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    }
    if (baseGen !== badgeGeneration || seq !== liveRefreshSeq) return;

    let latestStored: Record<string, unknown>;
    try {
      latestStored = await chrome.storage.local.get([RECORDING_KEY, LOST_KEY, 'ludy-extension-state']);
    } catch {
      return;
    }
    if (baseGen !== badgeGeneration || seq !== liveRefreshSeq || readStoredRecording(latestStored[RECORDING_KEY]) || latestStored[LOST_KEY]) return;
    const latestState = readState(latestStored['ludy-extension-state']);
    if (latestState.enabled.meetings !== true || activeAccount(latestState) === null) {
      await chrome.action.setBadgeText({ text: '' }).catch(() => undefined);
      if (baseGen !== badgeGeneration || seq !== liveRefreshSeq) return;
      await chrome.action.setTitle?.({ title: 'Ludy' }).catch(() => undefined);
      return;
    }

    const detected = detectActiveMeetingTab(tabs[0]);
    if (detected) {
      await chrome.action.setBadgeText({ text: '●' }).catch(() => undefined);
      if (baseGen !== badgeGeneration || seq !== liveRefreshSeq) return;
      await chrome.action.setBadgeBackgroundColor?.({ color: '#16a34a' }).catch(() => undefined);
      if (baseGen !== badgeGeneration || seq !== liveRefreshSeq) return;
      await chrome.action
        .setTitle?.({ title: T.detectedBadgeTitle.replace('{platform}', meetingPlatformLabel(detected.platform)) })
        .catch(() => undefined);
    } else {
      await chrome.action.setBadgeText({ text: '' }).catch(() => undefined);
      if (baseGen !== badgeGeneration || seq !== liveRefreshSeq) return;
      await chrome.action.setTitle?.({ title: 'Ludy' }).catch(() => undefined);
    }
  } catch {
    // Never fail the background service worker on transient tab/action errors.
  }
}

// The recording ended by itself (A1, #3159): the badge says "!" (not "REC", nothing is recording) until the member opens the popup, which
// shows when and why. No new permission: the badge and the storage the extension already uses.
async function markLost(lost: LostState): Promise<void> {
  stopEpoch += 1;
  const wasAlreadyStopped = stoppedRecordingIds.has(lost.meetingId);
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
      loadState(chrome.storage.local).catch(() => undefined),
    ]);
    const rawExisting = storedRec[RECORDING_KEY];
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
    const storedScope = readPendingScope(storedScopeRec[scopeStorageKey]);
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
      await applyLostBadge(gen).catch(() => undefined);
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
}

async function removeRecordingKeyWithRetry(): Promise<boolean> {
  await safeClearSessionLiveNotes();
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
    rawStored = (await chrome.storage.local.get(RECORDING_KEY))[RECORDING_KEY];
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

async function start(request: StartRequest): Promise<StartReply> {
  // The consent gate, again: the popup cannot skip it.
  const blocker = consentBlocker(request);
  if (blocker) return { ok: false, reason: blocker };
  const liveState = await reconcileStaleRecording();
  if (liveState === 'live' || liveState === 'remove_failed') return { ok: false, reason: 'busy' };
  if (liveState === 'read_failed') return { ok: false, reason: 'setup' };
  let state: Awaited<ReturnType<typeof loadState>>;
  try {
    state = await loadState(chrome.storage.local);
  } catch {
    return { ok: false, reason: 'setup' };
  }
  const account = activeAccount(state);
  if (!account || state.enabled.meetings !== true) return { ok: false, reason: 'signedOut' };
  let hasPermissions = false;
  try {
    hasPermissions = await chrome.permissions.contains({ permissions: ['tabCapture', 'offscreen'] });
  } catch {
    return { ok: false, reason: 'permission' };
  }
  if (!hasPermissions) return { ok: false, reason: 'permission' };
  if (stopInFlight !== null) return { ok: false, reason: 'setup' };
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
  // Never start an unrecoverable recording without a verified owner tokenId (#4725).
  if (!me?.tokenId || me.orgId !== account.orgId || !offscreenReady) {
    await closeOffscreen();
    return { ok: false, reason: 'setup' };
  }
  if (account.tokenId !== me.tokenId) {
    const currentState = await loadState(chrome.storage.local).catch(() => null);
    const currentAccount = currentState?.accounts[account.orgId];
    if (currentState && currentAccount?.token === account.token && currentAccount.tokenId !== me.tokenId) {
      await saveState(chrome.storage.local, {
        ...currentState,
        accounts: { ...currentState.accounts, [account.orgId]: { ...currentAccount, tokenId: me.tokenId } },
      }).catch(() => undefined);
    }
  }
  const scope: RecordingScope = {
    orgId: account.orgId,
    address: state.apiAddress,
    tokenId: me.tokenId,
  };
  if (stopInFlight !== null) {
    await closeOffscreen();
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
  if (stopInFlight !== null) {
    await closeOffscreen();
    await setBadge(null).catch(() => undefined);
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
  let reply: StartReply;
  inFlightStartScope = scope;
  try {
    reply = await sendCaptureStartToOffscreen(message);
  } catch {
    await closeOffscreen();
    await setBadge(null).catch(() => undefined);
    return { ok: false, reason: 'setup' };
  } finally {
    if (inFlightStartScope === scope) inFlightStartScope = null;
  }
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
  try {
    await chrome.storage.local.set({
      [RECORDING_KEY]: recording,
      [pendingScopeKey(reply.meetingId)]: scope,
    });
  } catch {
    const alreadyStopped = stoppedRecordingIds.has(reply.meetingId);
    recordStoppedRecordingId(reply.meetingId);
    if (!alreadyStopped) {
      await chrome.runtime.sendMessage({ target: 'offscreen', type: 'capture-stop' }).catch(() => undefined);
    }
    await serializeMeetingTerminal(reply.meetingId, async () => {
      await removeMatchingRecordingKey(reply.meetingId).catch(() => undefined);
      await closeOffscreenOnce(reply.meetingId).catch(() => undefined);
      await setBadge(null).catch(() => undefined);
    });
    return { ok: false, reason: 'setup' };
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
  if (stopInFlight === null) {
    await setBadge(recording).catch(() => undefined);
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
  const stored = readStoredRecording(
    (await chrome.storage.local.get(RECORDING_KEY).catch(() => ({}) as Record<string, unknown>))[RECORDING_KEY],
  );
  if (!stored || isPauseInvalidated(epoch, stored.meetingId)) {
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
  const latest = readStoredRecording(
    (await chrome.storage.local.get(RECORDING_KEY).catch(() => ({}) as Record<string, unknown>))[RECORDING_KEY],
  );
  if (!latest || latest.meetingId !== stored.meetingId || isPauseInvalidated(epoch, latest.meetingId)) {
    return { ok: false, reason: 'idle' };
  }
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
    paused: reply.paused,
    elapsedMs: reply.elapsedMs,
    ...(!reply.paused ? { resumedAt: reply.resumedAt ?? Date.now() } : {}),
  };
  try {
    await chrome.storage.local.set({ [RECORDING_KEY]: nextRecording });
  } catch {
    // Keep in-memory state and toolbar badge consistent with offscreen on transient storage write errors.
  }
  setBoundedMap(activeRecordings, nextRecording.meetingId, nextRecording);
  if (isPauseInvalidated(epoch, latest.meetingId)) {
    if (stoppedRecordingIds.has(latest.meetingId)) {
      const currentRec = readStoredRecording(
        (await chrome.storage.local.get(RECORDING_KEY).catch(() => ({}) as Record<string, unknown>))[RECORDING_KEY],
      );
      if (currentRec?.meetingId === latest.meetingId) {
        await removeRecordingKeyWithRetry().catch(() => undefined);
        await setBadge(null).catch(() => undefined);
      }
    }
    return { ok: false, reason: 'idle' };
  }
  await setBadge(nextRecording, reply.elapsedMs).catch(() => undefined);
  return reply;
}

function stop(): Promise<StopReply> {
  if (!stopInFlight) {
    stopEpoch += 1;
    stopInFlight = runStop().finally(() => {
      stopInFlight = null;
    });
  }
  return stopInFlight;
}

async function runStop(): Promise<StopReply> {
  const pendingStart = startInFlight;
  if (pendingStart) {
    await pendingStart.catch(() => undefined);
  }
  const existing = readStoredRecording(
    (await chrome.storage.local.get(RECORDING_KEY).catch(() => ({}) as Record<string, unknown>))[RECORDING_KEY],
  );
  if (existing && !activeRecordings.has(existing.meetingId)) {
    setBoundedMap(activeRecordings, existing.meetingId, existing);
  }
  if (existing && stoppedRecordingIds.has(existing.meetingId)) {
    return serializeMeetingTerminal(existing.meetingId, async () => {
      const removed = await removeMatchingRecordingKey(existing.meetingId);
      await setBadge(null).catch(() => undefined);
      await closeOffscreenOnce(existing.meetingId).catch(() => undefined);
      return removed ? { ok: false, reason: 'idle' } : { ok: false, reason: 'error' };
    });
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
      const rawCurrent = (await chrome.storage.local.get(RECORDING_KEY))[RECORDING_KEY];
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
    // Remove RECORDING_KEY before setBadge(null) invokes refreshLiveMeetingBadge() so it never reads the stale key and bails out.
    const removeAndRefreshBadge = (shouldRemoveRecording ? removeRecordingKeyWithRetry() : Promise.resolve(true))
      .catch(() => false)
      .then(async (removed) => {
        await setBadge(null).catch(() => undefined);
        return removed;
      });
    const [removeResult] = await Promise.allSettled([
      removeAndRefreshBadge,
      closeOffscreenOnce(targetMeetingId),
      ...(reply.ok && reply.uploaded ? [chrome.storage.local.remove(pendingScopeKey(reply.meetingId))] : []),
      ...(recordRecentPromise ? [recordRecentPromise] : []),
    ]);
    if (reply.ok) return reply;
    return removeResult.status === 'fulfilled' && removeResult.value ? reply : { ok: false, reason: 'error' };
  };
  return targetMeetingId ? serializeMeetingTerminal(targetMeetingId, finalizeStop) : finalizeStop();
}

chrome.runtime.onMessage.addListener((raw, sender, respond) => {
  // Only this extension's own pages and the offscreen document speak to the worker.
  if (!isOwnSender(sender, chrome.runtime.id)) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const message = raw as { type?: string };
  if (message.type === 'tick') {
    // A tick whose time is not a finite number is dropped: the badge keeps its last value.
    const tick = parseTick(raw);
    if (!tick || stopInFlight) return undefined;
    const gen = badgeGeneration;
    const epoch = stopEpoch;
    void chrome.storage.local
      .get(RECORDING_KEY)
      .then((stored) => {
        if (stopInFlight || epoch !== stopEpoch || gen !== badgeGeneration) return;
        const storedState = readStoredRecording(stored[RECORDING_KEY]);
        if (!storedState) return;
        const state = activeRecordings.get(storedState.meetingId) ?? storedState;
        if (state.paused === true || stoppedRecordingIds.has(state.meetingId)) return;
        return setBadge(state, tick.elapsedMs);
      })
      .catch(() => undefined);
    return undefined;
  }
  if (message.type === 'pause') {
    void setPaused(true).then(respond, () => respond({ ok: false, reason: 'error' } satisfies PauseReply));
    return true;
  }
  if (message.type === 'resume') {
    void setPaused(false).then(respond, () => respond({ ok: false, reason: 'error' } satisfies PauseReply));
    return true;
  }
  if (message.type === 'lost') {
    const lost = parseLost(raw);
    if (!lost) return undefined;
    // Works even if the member clicked Stop while the saved part was uploading: the notice is about the recording that ended by itself.
    void markLost({ meetingId: lost.meetingId, title: lost.title, reason: lost.reason, at: Date.now(), uploaded: lost.uploaded }).then(
      () => respond({ ok: true }),
      () => respond({ ok: false }),
    );
    return true;
  }
  if (message.type === 'start') {
    const request = parseStartRequest(raw);
    if (!request) {
      respond({ ok: false, reason: 'invalid' } satisfies StartReply);
      return undefined;
    }
    void startLocked(request).then(respond, () => respond({ ok: false, reason: 'setup' } satisfies StartReply));
    return true;
  }
  if (message.type === 'stop') {
    void stop().then(respond, () => respond({ ok: false, reason: 'error' } satisfies StopReply));
    return true;
  }
  return undefined;
});

chrome.tabs?.onUpdated?.addListener((_tabId, changeInfo, tab) => {
  if (tab?.active !== false && (changeInfo.url !== undefined || changeInfo.status === 'complete' || changeInfo.title !== undefined)) {
    void refreshLiveMeetingBadge();
  }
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

chrome.permissions?.onRemoved?.addListener(() => {
  void refreshLiveMeetingBadge();
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== 'local' || typeof changes !== 'object' || changes === null) return;
  let shouldClearLiveNotes = false;
  if ('ludy-extension-state' in changes) {
    const stateChange = changes['ludy-extension-state'];
    const oldState = readState(stateChange?.oldValue);
    const newState = readState(stateChange?.newValue);
    const oldAccount = activeAccount(oldState);
    const newAccount = activeAccount(newState);
    if (
      !newAccount ||
      oldState.activeOrg !== newState.activeOrg ||
      (oldAccount !== null &&
        (oldAccount.token !== newAccount.token ||
          (oldAccount.tokenId !== undefined && newAccount.tokenId !== undefined && oldAccount.tokenId !== newAccount.tokenId)))
    ) {
      shouldClearLiveNotes = true;
    }
  }
  if (RECORDING_KEY in changes && readStoredRecording(changes[RECORDING_KEY]?.newValue) === undefined) {
    shouldClearLiveNotes = true;
  }
  if (shouldClearLiveNotes) {
    void safeClearSessionLiveNotes();
  }
  if (RECORDING_KEY in changes || LOST_KEY in changes || 'ludy-extension-state' in changes) {
    void refreshLiveMeetingBadge();
  }
});

if (typeof chrome.tabs?.query === 'function') {
  void refreshLiveMeetingBadge();
}

