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
const stoppedRecordingIds = new Set<string>();
const START_NETWORK_TIMEOUT_MS = 3_000;

function recordStoppedRecordingId(meetingId: string): void {
  stoppedRecordingIds.add(meetingId);
  if (stoppedRecordingIds.size > 32) {
    const oldest = stoppedRecordingIds.values().next().value;
    if (oldest !== undefined) stoppedRecordingIds.delete(oldest);
  }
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
    if (stored[RECORDING_KEY] || stored[LOST_KEY]) return;

    const state = readState(stored['ludy-extension-state']);
    if (state.enabled.meetings !== true) {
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
      latestStored = await chrome.storage.local.get([RECORDING_KEY, LOST_KEY]);
    } catch {
      return;
    }
    if (baseGen !== badgeGeneration || seq !== liveRefreshSeq || latestStored[RECORDING_KEY] || latestStored[LOST_KEY]) return;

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
  recordStoppedRecordingId(lost.meetingId);
  badgeGeneration += 1;
  const [storedRec, state] = await Promise.all([
    chrome.storage.local.get(RECORDING_KEY),
    loadState(chrome.storage.local),
  ]);
  const existing = storedRec[RECORDING_KEY] as RecordingState | undefined;
  const address = existing?.address ?? state.apiAddress;
  const scopedLost: LostState =
    existing && existing.meetingId === lost.meetingId
      ? {
          ...lost,
          ...(existing.orgId ? { orgId: existing.orgId } : {}),
          ...(address ? { address } : {}),
          ...(existing.tokenId ? { tokenId: existing.tokenId } : {}),
        }
      : { ...lost, ...(address ? { address } : {}) };
  const ownsRecording = !existing || existing.meetingId === lost.meetingId;
  // Persist LOST_KEY before deleting RECORDING_KEY so storage.onChanged never sees both absent.
  // Skip overwriting LOST_KEY if a newer, different recording already owns RECORDING_KEY.
  if (ownsRecording) {
    await chrome.storage.local.set({ [LOST_KEY]: scopedLost });
    await chrome.storage.local.remove(RECORDING_KEY);
    await clearSessionLiveNotes(chrome.storage.session);
  }
  if (lost.uploaded) {
    await chrome.storage.local.remove(pendingScopeKey(lost.meetingId)).catch(() => undefined);
    const matchingAccount = scopedLost.orgId ? state.accounts[scopedLost.orgId] : undefined;
    const stillSignedIn =
      matchingAccount !== undefined &&
      (matchingAccount.tokenId === undefined || matchingAccount.tokenId === scopedLost.tokenId);
    const recentKey = stillSignedIn
      ? recentMeetingsAccountKey({
          appAddress: state.appAddress,
          apiAddress: scopedLost.address ?? state.apiAddress,
          orgId: scopedLost.orgId,
          tokenId: scopedLost.tokenId,
        })
      : null;
    if (recentKey) {
      const lengthSeconds =
        existing && existing.meetingId === lost.meetingId
          ? Math.max(0, Math.round(recordingElapsedMs(existing, lost.at) / 1000))
          : 0;
      await recordRecentMeeting(chrome.storage.local, recentKey, {
        meetingId: lost.meetingId,
        title: lost.title,
        recordedAtMs: lost.at,
        lengthSeconds,
        status: 'uploaded',
      }).catch(() => undefined);
    }
  } else if (scopedLost.orgId && scopedLost.address) {
    await chrome.storage.local
      .set({
        [pendingScopeKey(lost.meetingId)]: {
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
    await closeOffscreen();
  }
}

async function removeRecordingKeyWithRetry(): Promise<boolean> {
  await clearSessionLiveNotes(chrome.storage.session);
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

async function reconcileStaleRecording(): Promise<'none' | 'cleared' | 'live' | 'remove_failed'> {
  const stored = (await chrome.storage.local.get(RECORDING_KEY))[RECORDING_KEY] as RecordingState | undefined;
  if (!stored) return 'none';
  if (!stoppedRecordingIds.has(stored.meetingId) && (await isOffscreenCaptureLive())) return 'live';
  recordStoppedRecordingId(stored.meetingId);
  const removed = await removeRecordingKeyWithRetry();
  if (!removed) return 'remove_failed';
  await setBadge(null).catch(() => undefined);
  await closeOffscreen().catch(() => undefined);
  return 'cleared';
}

async function start(request: StartRequest): Promise<StartReply> {
  // The consent gate, again: the popup cannot skip it.
  const blocker = consentBlocker(request);
  if (blocker) return { ok: false, reason: blocker };
  const liveState = await reconcileStaleRecording();
  if (liveState === 'live' || liveState === 'remove_failed') return { ok: false, reason: 'busy' };
  const state = await loadState(chrome.storage.local);
  const account = activeAccount(state);
  if (!account || state.enabled.meetings !== true) return { ok: false, reason: 'signedOut' };
  if (!(await chrome.permissions.contains({ permissions: ['tabCapture', 'offscreen'] }))) return { ok: false, reason: 'permission' };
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
    const currentState = await loadState(chrome.storage.local);
    const currentAccount = currentState.accounts[account.orgId];
    if (currentAccount?.token === account.token && currentAccount.tokenId !== me.tokenId) {
      await saveState(chrome.storage.local, {
        ...currentState,
        accounts: { ...currentState.accounts, [account.orgId]: { ...currentAccount, tokenId: me.tokenId } },
      }).catch(() => undefined);
    }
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
  try {
    reply = await sendCaptureStartToOffscreen(message);
  } catch {
    await closeOffscreen();
    return { ok: false, reason: 'setup' };
  }
  if (!reply.ok) {
    await closeOffscreen();
    return reply;
  }
  const scope: RecordingScope = {
    orgId: account.orgId,
    address: state.apiAddress,
    tokenId: me.tokenId,
  };
  const recording: RecordingState = {
    meetingId: reply.meetingId,
    title: request.title.trim(),
    startedAt: reply.startedAt,
    keepVideo: reply.videoMissing ? false : request.keepVideo,
    micMissing: reply.micMissing,
    ...(reply.videoMissing ? { videoMissing: true } : {}),
    ...scope,
  };
  if (stoppedRecordingIds.has(reply.meetingId)) {
    await setBadge(null).catch(() => undefined);
    return { ok: false, reason: 'setup' };
  }
  try {
    await chrome.storage.local.remove(LOST_KEY);
    await chrome.storage.local.set({
      [RECORDING_KEY]: recording,
      [pendingScopeKey(reply.meetingId)]: scope,
    });
  } catch {
    recordStoppedRecordingId(reply.meetingId);
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'capture-stop' }).catch(() => undefined);
    await closeOffscreen();
    await setBadge(null).catch(() => undefined);
    return { ok: false, reason: 'setup' };
  }
  if (stoppedRecordingIds.has(reply.meetingId)) {
    const currentRec = (await chrome.storage.local.get(RECORDING_KEY).catch(() => ({}) as Record<string, unknown>))[RECORDING_KEY] as RecordingState | undefined;
    if (currentRec?.meetingId === reply.meetingId) {
      await removeRecordingKeyWithRetry().catch(() => undefined);
    }
    await setBadge(null).catch(() => undefined);
    await closeOffscreen();
    return { ok: false, reason: 'setup' };
  }
  await setBadge(recording).catch(() => undefined);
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
  const stored = (await chrome.storage.local.get(RECORDING_KEY).catch(() => ({}) as Record<string, unknown>))[RECORDING_KEY] as RecordingState | undefined;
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
      await removeRecordingKeyWithRetry().catch(() => undefined);
      await setBadge(null).catch(() => undefined);
      await closeOffscreen().catch(() => undefined);
    }
    return reply;
  }
  const latest = (await chrome.storage.local.get(RECORDING_KEY).catch(() => ({}) as Record<string, unknown>))[RECORDING_KEY] as RecordingState | undefined;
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
  await chrome.storage.local.set({ [RECORDING_KEY]: nextRecording });
  if (isPauseInvalidated(epoch, latest.meetingId)) {
    if (stoppedRecordingIds.has(latest.meetingId)) {
      const currentRec = (await chrome.storage.local.get(RECORDING_KEY).catch(() => ({}) as Record<string, unknown>))[RECORDING_KEY] as RecordingState | undefined;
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
  const existing = (await chrome.storage.local.get(RECORDING_KEY).catch(() => ({}) as Record<string, unknown>))[RECORDING_KEY] as RecordingState | undefined;
  if (existing && stoppedRecordingIds.has(existing.meetingId)) {
    const removed = await removeRecordingKeyWithRetry();
    await setBadge(null).catch(() => undefined);
    await closeOffscreen().catch(() => undefined);
    return removed ? { ok: false, reason: 'idle' } : { ok: false, reason: 'error' };
  }
  let reply: StopReply | null = null;
  try {
    const raw = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'capture-stop' })) as StopReply | undefined;
    if (raw && typeof raw.ok === 'boolean') reply = raw;
  } catch {
    reply = null;
  }
  // Keep RECORDING_KEY and offscreen intact until stop/idle is confirmed or no offscreen document exists.
  if (reply === null || (!reply.ok && reply.reason === 'error')) {
    const offscreenOpen = reply === null ? await isOffscreenOpen() : 'unknown';
    if (offscreenOpen === false) {
      if (existing) recordStoppedRecordingId(existing.meetingId);
      const removed = await removeRecordingKeyWithRetry();
      await setBadge(null).catch(() => undefined);
      return removed ? { ok: false, reason: 'idle' } : { ok: false, reason: 'error' };
    }
    return { ok: false, reason: 'error' };
  }
  if (reply.ok) recordStoppedRecordingId(reply.meetingId);
  if (existing) recordStoppedRecordingId(existing.meetingId);
  const recordRecentPromise =
    reply.ok && reply.uploaded && existing && existing.meetingId === reply.meetingId
      ? (async () => {
          const state = await loadState(chrome.storage.local);
          const matchingAccount = existing.orgId ? state.accounts[existing.orgId] : undefined;
          const stillSignedIn =
            matchingAccount !== undefined &&
            (matchingAccount.tokenId === undefined || matchingAccount.tokenId === existing.tokenId);
          if (!stillSignedIn) return;
          const recentKey = recentMeetingsAccountKey({
            appAddress: state.appAddress,
            apiAddress: existing.address ?? state.apiAddress,
            orgId: existing.orgId,
            tokenId: existing.tokenId,
          });
          if (!recentKey) return;
          const nowMs = Date.now();
          await recordRecentMeeting(chrome.storage.local, recentKey, {
            meetingId: reply.meetingId,
            title: existing.title,
            recordedAtMs: nowMs,
            lengthSeconds: Math.max(0, Math.round(recordingElapsedMs(existing, nowMs) / 1000)),
            status: 'uploaded',
          });
        })().catch(() => undefined)
      : null;
  const [removeResult] = await Promise.allSettled([
    removeRecordingKeyWithRetry(),
    setBadge(null),
    closeOffscreen(),
    ...(reply.ok && reply.uploaded ? [chrome.storage.local.remove(pendingScopeKey(reply.meetingId))] : []),
    ...(recordRecentPromise ? [recordRecentPromise] : []),
  ]);
  if (reply.ok) return reply;
  return removeResult.status === 'fulfilled' && removeResult.value ? reply : { ok: false, reason: 'error' };
}

chrome.runtime.onMessage.addListener((raw, sender, respond) => {
  // Only this extension's own pages and the offscreen document speak to the worker.
  if (!isOwnSender(sender, chrome.runtime.id)) return undefined;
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
        const state = stored[RECORDING_KEY] as RecordingState | undefined;
        if (!state || state.paused === true || stoppedRecordingIds.has(state.meetingId)) return;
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
    void markLost({ meetingId: lost.meetingId, title: lost.title, reason: lost.reason, at: Date.now(), uploaded: lost.uploaded }).catch(() => undefined);
    return undefined;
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
  if (areaName === 'local' && (RECORDING_KEY in changes || LOST_KEY in changes || 'ludy-extension-state' in changes)) {
    void refreshLiveMeetingBadge();
  }
});

if (typeof chrome.tabs?.query === 'function') {
  void refreshLiveMeetingBadge();
}

