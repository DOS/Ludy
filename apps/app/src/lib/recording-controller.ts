// SPDX-License-Identifier: AGPL-3.0-only
// The in-app recorder as an app-level controller (Meetings, #3197). The microphone, the MediaRecorder, the on-device chunk
// writer, the wake lock, the live-notes capture and the upload all live here, in a module-level singleton, so moving between
// app screens does not stop a recording. The recorder screen (routes/meeting-record.tsx) and the header bar
// (components/recording-chip.tsx) are only views of it. A full page unload still ends the devices, so a recording asks first
// (beforeunload). The recording stops by itself at the longest meeting the server takes (MAX_MEETING_SECONDS). No AI here.
import { CAPTURE_HEARTBEAT_SECONDS, MAX_MEETING_SECONDS, type LiveConsentMethod, type MeetingLanguage, type BuiltInSummaryTemplate, type MeetingVisibility } from '@ludy/kernel-contract';
import {
  assembleRecording,
  beginRecording,
  createBrowserLiveRecorder,
  createClock,
  pickRecorderMime,
  prepareCapture,
  RECORDING_NOTICE,
  startLiveCapture,
  stopReasonForUpload,
  uploadAfterLive,
  type ChunkStore,
  type LiveCapture,
  type RecordingKind,
  type RecordingMeta,
  type RecordingWriter,
} from '@ludy/meeting-recorder';
import { errorMessage, orpc, queryClient, sendLiveChunk, uploadMeetingMedia } from './api.ts';
import { isConsentMethodNotAllowed } from './meeting-record-workbench.ts';
import { requestUserMediaWithAudioFallback, setActiveRecordingAudioStream } from './meeting-recording-health.ts';
import { setLocalRecording } from './recording-indicator.ts';
import { toast } from './toast.ts';

export type RecorderPhase = 'idle' | 'starting' | 'recording' | 'paused' | 'uploading';

export interface RecorderSnapshot {
  phase: RecorderPhase;
  // The last thing worth telling on the recorder screen, already in words; null when there is none.
  error: string | null;
  // The recording being uploaded (a recovered one or the one just stopped).
  busyId: string | null;
  withVideo: boolean;
  // Whether live notes were opted in for the active recording; false when idle.
  liveNotes: boolean;
  // The org the running recording belongs to; null when none runs.
  slug: string | null;
  // The meeting being recorded; null when no live recording is active.
  meetingId: string | null;
  // Only while a recording with video runs: the recorder screen shows it as a preview.
  stream: MediaStream | null;
  // Pre-tagged Project/Customer/Deal kept for the locked context view if the user navigates away and returns mid-recording (#8913).
  context?: { projectId: string; partyId: string; dealId: string } | null;
}

export interface StartInput {
  store: ChunkStore;
  scope: string;
  slug: string;
  title: string;
  language: MeetingLanguage;
  visibility: MeetingVisibility;
  summaryTemplate: BuiltInSummaryTemplate;
  withVideo: boolean;
  liveNotes: boolean;
  consentMethod: LiveConsentMethod;
  // Optional microphone deviceId chosen during pre-record mic check (#12632).
  audioDeviceId?: string | undefined;
  // Optional pre-tagged context linked atomically on meetings.meeting.create (#8913).
  projectId?: string | undefined;
  partyId?: string | undefined;
  dealId?: string | undefined;
  // A booking opens the recorder with its contact, calendar event and agenda (L1, #2587).
  prefill: { projectId?: string | undefined; partyId?: string | undefined; dealId?: string | undefined; calendarEventId?: string | undefined; agendaId?: string | undefined };
}

type Translate = (key: string, params?: Record<string, string>) => string;

// Everything a running recording holds; one object so cleanup stops all of it.
interface Live {
  stream: MediaStream;
  recorder: MediaRecorder;
  writer: RecordingWriter;
  pending: Set<Promise<void>>;
  wakeLock: { release(): Promise<void> } | null;
  failed: boolean;
  // The audio-only recorder that sends pieces to the server when live notes were ticked (ADR-0052 L4a); null otherwise.
  liveCapture: LiveCapture | null;
  // Where the finished upload goes: the device store it is read from and the org it opens in.
  ctx: { store: ChunkStore; slug: string };
  // The capture of this call tells the server it is alive every CAPTURE_HEARTBEAT_SECONDS (ADR-0055 slice 1, #4123); null before the recorder starts and once it is over.
  heartbeat: ReturnType<typeof setInterval> | null;
  // True once the server has been told the capture is over (it is told once).
  captureEnded: boolean;
  // True once the end of this recording is being handled (onStopped runs once, whichever of stop, onstop or onerror comes first).
  stoppedHandled: boolean;
  // The wait for a stop event the browser still owes (after stop, an error, or Stop on a recorder it already ended); null otherwise.
  stopFallback: ReturnType<typeof setTimeout> | null;
}

// How long an ended recorder's last chunk and stop event are waited for before the end is handled anyway.
const STOP_EVENT_WAIT_MS = 1000;
// A live recorder flushing a large final video/audio chunk can take longer than an already-ended one.
const LIVE_STOP_EVENT_WAIT_MS = 5000;
// How long onStopped waits for queued IndexedDB chunk/metadata writes to settle before proceeding with what is already saved.
const PENDING_DRAIN_TIMEOUT_MS = 10_000;

function getStreamTracks(stream: MediaStream): MediaStreamTrack[] {
  try {
    const tracks = stream.getTracks();
    return Array.isArray(tracks) ? tracks : [];
  } catch {
    return [];
  }
}

function stopStreamTracks(stream: MediaStream): void {
  for (const track of getStreamTracks(stream)) {
    try {
      track.stop();
    } catch {
      // Ignore individual track stop failures so every remaining track and wake lock are still released.
    }
  }
}

function releaseWakeLock(lock: { release(): Promise<void> } | null): void {
  if (!lock) return;
  try {
    void Promise.resolve(lock.release()).catch(() => undefined);
  } catch {
    // Ignore synchronous wakeLock.release() failures during cleanup.
  }
}

function isMediaRecorderTypeSupported(type: string): boolean {
  try {
    return (
      typeof MediaRecorder !== 'undefined' &&
      typeof MediaRecorder.isTypeSupported === 'function' &&
      MediaRecorder.isTypeSupported(type) === true
    );
  } catch {
    return false;
  }
}

// Races work against a deadline; clears the timer as soon as work settles so no stray timer lingers.
async function waitWithin(work: Promise<unknown>, remainingMs: number): Promise<boolean> {
  if (remainingMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), remainingMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The server is told the capture is alive, or over when the person stopped. Best effort: a beat that does not get through is only missed, and an answer of "not open" (another capture took the call over after a long
// silence) never stops this recording.
function beat(meetingId: string, end = false): void {
  void orpc.meetings.captureHeartbeat.call({ meetingId, ...(end ? { end: true } : {}) }).catch(() => undefined);
}

// The capture ends now, not 90 seconds from now, so a new recording of the call is not refused by this one. Once.
function endCapture(l: Live): void {
  if (l.heartbeat !== null) {
    clearInterval(l.heartbeat);
    l.heartbeat = null;
  }
  if (l.captureEnded) return;
  l.captureEnded = true;
  if (!localOnly) {
    beat(l.writer.meta().meetingId, true);
  }
}

const CAPTURE_KIND_KEYS = {
  extension: 'record.captureKindExtension',
  app: 'record.captureKindApp',
  desktop: 'record.captureKindDesktop',
} as const;

// Another capture of this call exists (CAPTURE_ALREADY_RUNNING): which kind of client holds it and since when, in words; null for any other error.
function captureRunningMessage(error: unknown): string | null {
  const e = error as { code?: unknown; data?: unknown } | null;
  if (e?.code !== 'CAPTURE_ALREADY_RUNNING') return null;
  const { kind, since, own } = (e.data ?? {}) as { kind?: unknown; since?: unknown; own?: unknown };
  const at = typeof since === 'string' ? new Date(since) : null;
  const key = typeof kind === 'string' && Object.hasOwn(CAPTURE_KIND_KEYS, kind) ? CAPTURE_KIND_KEYS[kind as keyof typeof CAPTURE_KIND_KEYS] : null;
  if (!key || at === null || Number.isNaN(at.getTime())) return null;
  // The capture that holds it is the caller's own, of another meeting (the recorder rule, #5917): one person is in one call at a time.
  return translate(own === true ? 'record.captureRunningOwn' : 'record.captureRunning', {
    kind: translate(key),
    time: at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  });
}

type WakeLockApi = { request(type: 'screen'): Promise<{ release(): Promise<void> }> };
const requestWakeLock = async (): Promise<{ release(): Promise<void> } | null> => {
  try {
    return (await (navigator as Navigator & { wakeLock?: WakeLockApi }).wakeLock?.request('screen').catch(() => null)) ?? null;
  } catch {
    return null;
  }
};

const IDLE: RecorderSnapshot = { phase: 'idle', error: null, busyId: null, withVideo: false, liveNotes: false, slug: null, meetingId: null, stream: null, context: null };
// The longest a sign-out or an org switch waits for the recording to be saved; the copy stays on the device if the upload is still running.
const SAVE_WAIT_MS = 60_000;
const MAX_MS = MAX_MEETING_SECONDS * 1000;
const RECORD_PATH = /^\/([^/]+)\/meetings\/record\/?$/;

function isOnOrgRecordScreen(slug: string): boolean {
  if (typeof window === 'undefined') return true;
  const pathname = window.location?.pathname;
  if (typeof pathname !== 'string') return false;
  const match = RECORD_PATH.exec(pathname);
  if (!match?.[1]) return false;
  try {
    return decodeURIComponent(match[1]) === slug;
  } catch {
    return match[1] === slug;
  }
}

let state: RecorderSnapshot = IDLE;
const listeners = new Set<() => void>();
const clock = createClock();
let live: Live | null = null;
let title = '';
// The meeting created for the current start, reused if a later local step fails, so a retry makes no second meeting.
let createdMeetingId: string | null = null;
// What that meeting was made for: a start with other details (another title, org or consent) makes its own.
let createdFor = '';
let linkedMeetingId: string | null = null;
// Recordings this tab wrote: shown in the recovery list at once; another tab's only once its heartbeat is stale.
const ownIds = new Set<string>();
// Recordings being uploaded right now: one recording is never uploaded twice at once.
const inFlight = new Set<string>();
// Whether Stop was pressed on the recorder screen (where the finished upload opens the meeting) or elsewhere (a toast with a button).
let stoppedOnRecordScreen = true;
// Set while the member is leaving (sign-out): the finished upload says nothing and goes nowhere, the member is on the way out.
let quiet = false;
// Set on silent cross-tab account switch: flush final chunks to local IndexedDB and stop without uploading under the new tab's token (#13315).
let localOnly = false;
// Set to give up a start that is still waiting for the microphone or the meeting.
let abortStart = false;
let ticker: ReturnType<typeof setInterval> | null = null;
let tick = 0;
let translate: Translate = (key) => key;
let navigateToMeeting: ((slug: string, meetingId: string) => void) | null = null;

// The host (components/recording-host.tsx) keeps these current: the words in the member's language, and how to open a meeting.
export const setRecorderTranslator = (next: Translate): void => void (translate = next);
export const setRecorderNavigator = (next: ((slug: string, meetingId: string) => void) | null): void => void (navigateToMeeting = next);

export const subscribeRecorder = (listener: () => void): (() => void) => {
  if (typeof listener !== 'function') return () => undefined;
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const getRecorderSnapshot = (): RecorderSnapshot => state;
// Read-only accessor for the active recording's MediaStream during 'recording'/'paused' (#12632).
// Keeps RecorderSnapshot.stream video-preview-only so existing video preview & tests stay intact.
export const getActiveAudioStream = (): MediaStream | null =>
  state.phase === 'recording' || state.phase === 'paused' ? (live?.stream ?? null) : null;
export const recorderElapsedMs = (): number => clock.elapsedMs(Date.now());
export const isOwnRecording = (id: string): boolean => ownIds.has(id);
export const clearRecorderError = (): void => patch({ error: null });

function notifyListeners(): void {
  const snapshot = Array.from(listeners);
  for (const listener of snapshot) {
    if (!listeners.has(listener)) continue;
    try {
      listener();
    } catch {
      // One failing subscriber must not abort notifications to later listeners (such as stopAndSave waiters).
    }
  }
}

function patch(next: Partial<RecorderSnapshot>): void {
  const merged = { ...state, ...next };
  if ((Object.keys(next) as Array<keyof RecorderSnapshot>).every((key) => merged[key] === state[key])) return;
  state = merged;
  syncSideEffects();
  notifyListeners();
}

// What follows the phase: the header bar, the timers, the unload guard and the wake lock's return.
function syncSideEffects(): void {
  const active = state.phase === 'recording' || state.phase === 'paused';
  if (active && live) {
    setLocalRecording({
      meetingId: live.writer.meta().meetingId,
      title,
      paused: state.phase === 'paused',
      slug: live.ctx.slug,
      elapsedMs: recorderElapsedMs,
      stop: () => stop(),
    });
    setActiveRecordingAudioStream(live.stream);
  } else {
    setLocalRecording(null);
    setActiveRecordingAudioStream(null);
  }
  if (active && ticker === null) {
    ticker = setInterval(onTick, 500);
  } else if (!active && ticker !== null) {
    clearInterval(ticker);
    ticker = null;
  }
  const guarded = state.phase !== 'idle' && !localOnly;
  if (typeof window === 'undefined') return;
  if (guarded) {
    window.addEventListener('beforeunload', warnBeforeLeaving);
    window.addEventListener('pagehide', flush);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', takeWakeLockAgain);
  } else {
    window.removeEventListener('beforeunload', warnBeforeLeaving);
    window.removeEventListener('pagehide', flush);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', takeWakeLockAgain);
  }
}

// Closing or reloading the tab ends the microphone: ask first. (What was saved stays on the device and is offered again.)
function warnBeforeLeaving(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = '';
}

function flush(): void {
  if (!live || live.recorder.state !== 'recording') return;
  try {
    live.recorder.requestData();
  } catch {
    // The recorder is ending: its stop event hands over the last chunk.
  }
}

// The browser drops the wake lock when the tab is hidden: take it again when the tab is back.
function takeWakeLockAgain(): void {
  const l = live;
  if (typeof document === 'undefined' || document.visibilityState !== 'visible' || !l || l.stoppedHandled || l.recorder.state === 'inactive') return;
  void requestWakeLock().then((lock) => {
    if (lock && live === l && !l.stoppedHandled) {
      // Two quick visibility changes can each take a lock: the one replaced is released, not leaked.
      const previous = l.wakeLock;
      l.wakeLock = lock;
      if (previous && previous !== lock) releaseWakeLock(previous);
    } else releaseWakeLock(lock);
  });
}

// Every half second while recording or paused: the longest length, and every tenth tick (5 s) the heartbeat that tells
// another tab this recording is live (a pause writes no chunk).
function onTick(): void {
  const l = live;
  if (!l) return;
  const elapsed = clock.elapsedMs(Date.now());
  tick += 1;
  if (tick % 10 === 0) trackPending(l, () => l.writer.touch(elapsed));
  if (state.phase === 'recording' && elapsed >= MAX_MS) {
    toast(translate('record.maxLength'), 'error');
    stop();
  }
}

function trackPending(l: Live, work: () => Promise<void>): void {
  try {
    const pending = Promise.resolve(work()).catch(() => undefined);
    l.pending.add(pending);
    void pending.finally(() => l.pending.delete(pending));
  } catch {
    // The device store failed: the recording still ends and uploads what it holds.
  }
}

function releaseDevices(l: Live | null, endRecorder: boolean): void {
  if (!l) return;
  if (live === l) live = null;
  if (endRecorder) l.stoppedHandled = true;
  if (l.heartbeat !== null) {
    clearInterval(l.heartbeat);
    l.heartbeat = null;
  }
  if (l.stopFallback !== null) {
    clearTimeout(l.stopFallback);
    l.stopFallback = null;
  }
  if (endRecorder) l.liveCapture?.abandon();
  if (endRecorder && l.recorder.state !== 'inactive') {
    try {
      l.recorder.stop();
    } catch {
      // already stopped
    }
  }
  stopStreamTracks(l.stream);
  const lock = l.wakeLock;
  l.wakeLock = null;
  releaseWakeLock(lock);
}

// Releases devices, server capture, and empty IDB metadata when a start is aborted or its tracks are already dead before recorder.start().
async function cleanupUnstartedCapture(
  store: ChunkStore,
  stream: MediaStream,
  writer: RecordingWriter,
  wakeLock: { release(): Promise<void> } | null,
  error: string | null,
): Promise<void> {
  stopStreamTracks(stream);
  releaseWakeLock(wakeLock);
  if (!localOnly) {
    beat(writer.meta().meetingId, true);
  }
  createdMeetingId = null;
  linkedMeetingId = null;
  createdFor = '';
  const orphanId = writer.meta().id;
  ownIds.delete(orphanId);
  try {
    await store.remove(orphanId);
  } catch {
    // Best-effort cleanup of the empty recording entry must not mask the abort/error or block returning to idle.
  }
  const finalError = abortStart ? null : error;
  quiet = false;
  localOnly = false;
  abortStart = false;
  patch({ phase: 'idle', liveNotes: false, slug: null, meetingId: null, stream: null, context: null, error: finalError });
}

export async function startRecording(input: StartInput): Promise<void> {
  if (state.phase !== 'idle') return;
  const { store, scope, slug, withVideo } = input;
  const kind: RecordingKind = withVideo ? 'video' : 'audio';
  title = input.title.trim();
  abortStart = false;
  // A quiet leaving that ended before this start (an aborted start, a finished save) never silences this recording.
  quiet = false;
  const activeContext = {
    projectId: input.projectId?.trim() ?? '',
    partyId: input.partyId?.trim() ?? '',
    dealId: input.dealId?.trim() ?? '',
  };
  patch({ phase: 'starting', error: null, withVideo, liveNotes: input.liveNotes, slug, meetingId: null, context: activeContext });
  const result = await prepareCapture<MediaStream, MediaRecorder>({
    openStore: async () => void (await store.list(scope)),
    getStream: () =>
      requestUserMediaWithAudioFallback(
        (constraints) => navigator.mediaDevices.getUserMedia(constraints),
        { withVideo, audioDeviceId: input.audioDeviceId },
      ),
    createMeeting: async () => {
      const projectId = input.projectId?.trim() || undefined;
      const partyId = input.partyId?.trim() || undefined;
      const dealId = input.dealId?.trim() || undefined;
      // The meeting row stores who confirmed the notice and how; the server refuses media for a meeting without it.
      const key = JSON.stringify([scope, title, input.language, input.visibility, input.summaryTemplate, input.consentMethod, withVideo, input.liveNotes, input.prefill.agendaId ?? null, projectId ?? null, partyId ?? null, dealId ?? null]);
      if (createdFor !== key) {
        createdMeetingId = null;
        linkedMeetingId = null;
        createdFor = key;
      }
      createdMeetingId ??= (
        await orpc.meetings.create.call({
          title,
          language: input.language,
          visibility: input.visibility,
          keepVideo: withVideo,
          summaryTemplate: input.summaryTemplate,
          consentMethod: input.consentMethod,
          consentNoticeVersion: RECORDING_NOTICE.version,
          liveNotes: input.liveNotes,
          ...(projectId ? { projectId } : {}),
          ...(partyId ? { partyId } : {}),
          ...(dealId ? { dealId } : {}),
          // A live recording is a capture: the server refuses a second one of the same call, reading it from the member's own calendar event when there is one (ADR-0055 slice 1, #4123).
          capture: input.prefill.agendaId ? { agendaId: input.prefill.agendaId } : {},
        })
      ).meetingId;
      const meetingId = createdMeetingId;
      if (abortStart) return meetingId;
      if (linkedMeetingId !== meetingId) {
        linkedMeetingId = meetingId;
        // A failed link never blocks the recording (the recorder can link on the meeting page).
        // Only link prefill.partyId here if the caller did not already pass the explicit partyId field (which links atomically on create or intentionally clears it).
        const fallbackPrefillParty = input.partyId === undefined && input.prefill.partyId ? input.prefill.partyId : undefined;
        const targets = [
          ...(fallbackPrefillParty ? [{ kind: 'party' as const, targetId: fallbackPrefillParty }] : []),
          ...(input.prefill.calendarEventId ? [{ kind: 'calendar_event' as const, targetId: input.prefill.calendarEventId }] : []),
        ];
        const results = await Promise.allSettled([
          ...targets.map((target) => orpc.meetings.links.add.call({ meetingId, ...target })),
          // "Ghi cuộc họp này" from the member's own calendar list: the meeting is linked to that event once it exists (B1).
          ...(input.prefill.agendaId ? [orpc.meetings.agenda.link.call({ agendaId: input.prefill.agendaId, meetingId })] : []),
        ]);
        if (!quiet && !abortStart && results.some((r) => r.status === 'rejected')) toast(translate('links.prefillFailed'), 'error');
      }
      return meetingId;
    },
    makeRecorder: (stream) => {
      const mimeType = pickRecorderMime(isMediaRecorderTypeSupported, kind);
      return new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        audioBitsPerSecond: 64_000,
        ...(withVideo ? { videoBitsPerSecond: 1_500_000 } : {}),
      });
    },
    begin: async (meetingId, recorder) => {
      const mimeType = pickRecorderMime(isMediaRecorderTypeSupported, kind);
      const writer = await beginRecording(store, {
        id: crypto.randomUUID(),
        scope,
        meetingId,
        title,
        kind,
        mimeType: recorder.mimeType || mimeType || (withVideo ? 'video/webm' : 'audio/webm'),
        startedAt: Date.now(),
      });
      ownIds.add(writer.meta().id);
      return writer;
    },
    abortBegin: async (writer) => {
      const id = writer.meta().id;
      ownIds.delete(id);
      await store.remove(id);
    },
    wakeLock: requestWakeLock,
    // Leaving the recorder screen does not abort a start; only stopAndSave (sign-out, another org) does.
    unmounted: () => abortStart,
  });
  // The meeting was made (and its capture opened) but the recorder never started: free the call at once, and drop the cached meeting so a retry calls meetings.create again for a live capture check.
  if (result.status !== 'ready' && createdMeetingId !== null) {
    if (!localOnly) {
      beat(createdMeetingId, true);
    }
    createdMeetingId = null;
    linkedMeetingId = null;
    createdFor = '';
  }
  if (result.status === 'aborted') {
    quiet = false;
    localOnly = false;
    abortStart = false;
    patch({ phase: 'idle', liveNotes: false, slug: null, meetingId: null, stream: null, context: null });
    return;
  }
  if (result.status === 'failed') {
    quiet = false;
    localOnly = false;
    abortStart = false;
    if (isConsentMethodNotAllowed(result.error)) {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.consentPolicy.key() });
    }
    patch({
      phase: 'idle',
      liveNotes: false,
      slug: null,
      meetingId: null,
      stream: null,
      context: null,
      error:
        result.reason === 'store'
          ? translate('record.unsupported')
          : result.reason === 'device'
            ? translate(withVideo ? 'record.deviceDeniedVideo' : 'record.deviceDenied')
            : (captureRunningMessage(result.error) ?? errorMessage(result.error)),
    });
    return;
  }
  const { stream, recorder, writer } = result;
  // stopAndSave() can run on the microtask queue between prepareCapture resolving and startRecording resuming: never leak a live mic.
  if (abortStart) {
    await cleanupUnstartedCapture(store, stream, writer, result.wakeLock, null);
    return;
  }
  // If every track already ended during async setup (e.g. headset unplugged during meetings.create), fail with mic_lost instead of recording silence.
  const initialTracks = getStreamTracks(stream);
  if (initialTracks.length > 0 && initialTracks.every((track) => track.readyState === 'ended')) {
    await cleanupUnstartedCapture(store, stream, writer, result.wakeLock, translate('stopReason.mic_lost'));
    return;
  }
  const l: Live = { stream, recorder, writer, pending: new Set(), wakeLock: result.wakeLock, failed: false, liveCapture: null, ctx: { store, slug }, heartbeat: null, captureEnded: false, stoppedHandled: false, stopFallback: null };
  live = l;
  // A device that goes away mid-recording (microphone unplugged, permission taken back) ends its tracks: say why it stopped.
  for (const track of initialTracks) {
    track.addEventListener('ended', () => {
      if (live !== l || l.stoppedHandled || state.phase === 'uploading') return;
      trackPending(l, () => l.writer.markStopped('mic_lost'));
      const tracks = getStreamTracks(l.stream);
      if (tracks.length > 0 && tracks.every((t) => t.readyState === 'ended')) {
        stopRecorder(l);
      }
    });
  }
  recorder.ondataavailable = (event) => {
    const write = writer.addChunk(event.data, clock.elapsedMs(Date.now())).catch(() => {
      // The device refused a chunk (storage full): keep what is saved, stop, and say so.
      if (!l.failed) {
        l.failed = true;
        trackPending(l, () => l.writer.markStopped('storage_full'));
        patch({ error: translate('record.saveFailed') });
        stopRecorder(l);
      }
    });
    l.pending.add(write);
    void write.finally(() => l.pending.delete(write));
  };
  recorder.onstop = () => void onStopped(l);
  // The browser's recorder failed (encoder error, device gone): keep what the device holds, release the devices and upload it,
  // so the screen never stays on 'recording' with the microphone open.
  recorder.onerror = () => {
    if (live !== l || l.stoppedHandled) return;
    l.failed = true;
    stopRecorder(l);
  };
  try {
    clock.start(Date.now());
    tick = 0;
    // A chunk every 5 seconds is written to the device while recording.
    recorder.start(5000);
    l.heartbeat = setInterval(() => beat(writer.meta().meetingId), CAPTURE_HEARTBEAT_SECONDS * 1000);
    // A second, audio-only recorder sends pieces of about 15 seconds; none is made without the tick, and a failure
    // here never stops the recording.
    l.liveCapture = startLiveCapture({
      enabled: input.liveNotes,
      makeRecorder: () => createBrowserLiveRecorder(stream),
      send: (piece) => sendLiveChunk({ meetingId: writer.meta().meetingId, ...piece }),
      now: () => Date.now(),
    });
    // The meeting made for this start is now the recording's: a later start makes its own.
    createdMeetingId = null;
    linkedMeetingId = null;
    patch({ phase: 'recording', stream: withVideo ? stream : null, meetingId: writer.meta().meetingId });
  } catch (err) {
    // The recorder never ran: free the call at once, drop the cached meeting, and clean up the empty IDB entry.
    endCapture(l);
    createdMeetingId = null;
    linkedMeetingId = null;
    createdFor = '';
    releaseDevices(l, true);
    const orphanId = writer.meta().id;
    ownIds.delete(orphanId);
    try {
      await store.remove(orphanId);
    } catch {
      // Best-effort cleanup of the empty recording entry must not mask the start error.
    }
    quiet = false;
    localOnly = false;
    abortStart = false;
    patch({ phase: 'idle', liveNotes: false, slug: null, meetingId: null, error: errorMessage(err), stream: null, context: null });
  }
}

export function pauseOrResume(): void {
  const l = live;
  if (!l) return;
  if (l.recorder.state === 'recording') {
    // A recorder that refuses the change (it is ending) keeps the phase it has; its stop or error event ends it.
    try {
      l.recorder.pause();
    } catch {
      return;
    }
    l.liveCapture?.pause();
    clock.pause(Date.now());
    patch({ phase: 'paused' });
  } else if (l.recorder.state === 'paused') {
    try {
      l.recorder.resume();
    } catch {
      return;
    }
    l.liveCapture?.resume();
    clock.resume(Date.now());
    patch({ phase: 'recording' });
  }
}

export function stop(): void {
  const l = live;
  if (!l || (state.phase !== 'recording' && state.phase !== 'paused')) return;
  clock.pause(Date.now());
  // The result goes to the member where they pressed Stop: the recorder screen opens the meeting, another screen gets a toast.
  stoppedOnRecordScreen = isOnOrgRecordScreen(l.ctx.slug);
  patch({ phase: 'uploading' });
  // The recorder's own click: no stop reason goes with the upload (A1, #3159).
  trackPending(l, () => l.writer.markStopped('user'));
  endCapture(l);
  // The live recorder stops first; on localOnly cross-tab switch, abandon without flushing live chunks under the new tab's token (#13315).
  try {
    if (localOnly) {
      l.liveCapture?.abandon();
    } else {
      void l.liveCapture?.halt().catch(() => undefined);
    }
  } catch {
    // A live recorder that fails to stop never keeps the main recording from ending.
  }
  stopRecorder(l);
}

// Stops the browser's recorder, so the recorder never waits on 'uploading' for ever (onStopped runs once whichever comes first).
// Both a live stop() and an already-ended recorder schedule a fallback in case the browser never emits `stop`. One that throws
// on stop fires none and finishes right away.
function stopRecorder(l: Live): void {
  if (l.stoppedHandled) return;
  if (l.recorder.state === 'inactive') {
    l.stopFallback ??= setTimeout(() => void onStopped(l), STOP_EVENT_WAIT_MS);
    return;
  }
  try {
    l.recorder.stop();
  } catch {
    void onStopped(l);
    return;
  }
  if (!l.stoppedHandled) {
    l.stopFallback ??= setTimeout(() => void onStopped(l), LIVE_STOP_EVENT_WAIT_MS);
  }
}

// The browser fires the last chunk before `stop`: wait for every write, then upload what the device holds. Runs once per
// recording, and whatever fails on the way, the devices are released and the recorder goes back to 'idle'.
async function onStopped(l: Live): Promise<void> {
  if (l.stoppedHandled) return;
  l.stoppedHandled = true;
  if (l.stopFallback !== null) {
    clearTimeout(l.stopFallback);
    l.stopFallback = null;
  }
  let meta: RecordingMeta;
  let drainTimedOut = false;
  try {
    // However the recording ended, the capture of the call is over (a no-op after the person's own stop).
    endCapture(l);
    // A late chunk can arrive while the earlier writes are awaited: drain until none is left or the finite deadline expires.
    const drainDeadline = Date.now() + PENDING_DRAIN_TIMEOUT_MS;
    while (l.pending.size > 0) {
      const remaining = Math.min(PENDING_DRAIN_TIMEOUT_MS, drainDeadline - Date.now());
      if (remaining <= 0) {
        drainTimedOut = true;
        break;
      }
      const batch = [...l.pending];
      const settled = await waitWithin(Promise.allSettled(batch), remaining);
      if (!settled) {
        drainTimedOut = true;
        break;
      }
      for (const write of batch) l.pending.delete(write);
    }
    try {
      if (localOnly) {
        l.liveCapture?.abandon();
      } else {
        await l.liveCapture?.halt();
      }
    } catch {
      // The live pieces are best effort; the recording on the device is what is uploaded.
    }
    try {
      // The recorder stopped and nobody clicked, or the device filled: the browser or the device ended it.
      if (l.writer.meta().stopped === undefined) {
        const mark = l.writer.markStopped('unknown');
        if (drainTimedOut) {
          trackPending(l, () => mark);
        } else {
          const remaining = Math.min(PENDING_DRAIN_TIMEOUT_MS, Math.max(0, drainDeadline - Date.now()));
          const settled = remaining > 0 ? await waitWithin(mark, remaining) : false;
          if (!settled) {
            drainTimedOut = true;
            trackPending(l, () => mark);
          }
        }
      }
    } catch {
      // The device store failed: the reason is only missing, the chunks it holds are still uploaded.
    }
    meta = l.writer.meta();
  } catch (err) {
    // The devices are released in finally; nothing can be uploaded without the recording's details.
    const [stillBusy = null] = inFlight;
    patch({ phase: 'idle', liveNotes: false, busyId: stillBusy, slug: null, meetingId: null, context: null, stream: null, error: `${translate('record.uploadFailed')} ${errorMessage(err)}` });
    quiet = false;
    localOnly = false;
    return;
  } finally {
    releaseDevices(l, false);
  }
  if (state.phase !== 'uploading') {
    clock.pause(Date.now());
    patch({ phase: 'uploading' });
  }
  patch({ stream: null });
  if (meta.stopped !== 'user') {
    const message = translate('record.stoppedEarly', {
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      reason: translate(`stopReason.${meta.stopped ?? 'unknown'}`),
    });
    patch({ error: message });
    // The member may be on another screen now.
    if (!quiet) toast(message, 'error');
    stoppedOnRecordScreen = false;
  }
  if (localOnly) {
    const [stillBusy = null] = inFlight;
    patch({ phase: 'idle', liveNotes: false, busyId: stillBusy, slug: null, meetingId: null, context: null });
    quiet = false;
    localOnly = false;
    return;
  }
  // The live pieces are refused once the final recording is stored: they finish (or give up) first, then the upload.
  try {
    const uploaded = await uploadAfterLive(l.liveCapture, () => uploadRecording(l.ctx.store, l.ctx.slug, meta, l.failed || drainTimedOut, true));
    if (drainTimedOut && uploaded) cleanupLateSettledPending(l, meta.id);
  } finally {
    // uploadRecording returns the recorder to 'idle'; this covers a failure before it ran.
    if (state.phase === 'uploading') {
      const [stillBusy = null] = inFlight;
      patch({ phase: 'idle', liveNotes: false, busyId: stillBusy, slug: null, meetingId: null, context: null });
      quiet = false;
      localOnly = false;
    }
  }
}

// If a timed-out IDB write settles after an already-uploaded recording was removed, clean up any resurrected tail-only metadata/chunks.
function cleanupLateSettledPending(l: Live, recordingId: string): void {
  if (l.pending.size === 0) return;
  const batch = [...l.pending];
  void Promise.allSettled(batch)
    .then(async () => {
      for (const write of batch) l.pending.delete(write);
      if (l.pending.size > 0) {
        cleanupLateSettledPending(l, recordingId);
        return;
      }
      ownIds.delete(recordingId);
      await l.ctx.store.remove(recordingId);
    })
    .catch(() => undefined);
}

// Uploads a recording from the device (the one just stopped or one recovered), clears the device copy once it is stored.
export async function uploadRecording(
  store: ChunkStore,
  slug: string,
  meta: RecordingMeta,
  partial = false,
  justStopped = false,
  options?: { skipNavigate?: boolean | undefined },
): Promise<boolean> {
  // One upload at a time from the recovery list: a second Retry click while one runs sends nothing twice. The recording just
  // stopped always uploads (it is a new recording, and it alone brings the recorder back to 'idle').
  if (inFlight.has(meta.id) || (!justStopped && state.busyId !== null)) return false;
  inFlight.add(meta.id);
  patch({ busyId: meta.id });
  try {
    const recording = await assembleRecording(store, meta);
    if (!recording) {
      try {
        await store.remove(meta.id);
        ownIds.delete(meta.id);
      } catch {
        // Best-effort cleanup of an empty entry must not mask nothingSaved.
      }
      patch({ error: translate('record.nothingSaved') });
      return false;
    }
    await uploadMeetingMedia(meta.meetingId, meta.kind, recording.file, recording.lengthSeconds, stopReasonForUpload(meta));
    // Uploaded: clear the device copy and refresh queries best-effort so cleanup failures never misreport a persisted upload.
    try {
      await store.remove(meta.id);
      ownIds.delete(meta.id);
    } catch {
      // The server already persisted the upload; keep going without reporting uploadFailed.
    }
    try {
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
    } catch {
      // Cache invalidation is best effort once the upload has succeeded.
    }
    patch({ error: null });
    const message = translate(partial ? 'record.uploadedPartial' : 'record.uploaded');
    const onRecordScreen = isOnOrgRecordScreen(slug);
    if (quiet) {
      // Leaving: nothing to say here, and nowhere to go.
    } else if (!options?.skipNavigate && navigateToMeeting && (!justStopped || stoppedOnRecordScreen) && onRecordScreen) {
      toast(message, 'success');
      navigateToMeeting(slug, meta.meetingId);
    } else {
      const open = navigateToMeeting;
      toast(message, 'success', open ? { action: { label: translate('record.openMeeting'), run: () => open(slug, meta.meetingId) } } : {});
    }
    return true;
  } catch (err) {
    // The copy stays on the device, and the screen offers the upload again.
    const message = `${translate('record.uploadFailed')} ${errorMessage(err)}`;
    patch({ error: message });
    if (justStopped && !quiet) toast(message, 'error');
    return false;
  } finally {
    inFlight.delete(meta.id);
    // Another upload still running keeps the list busy, so a Retry of it cannot start it twice.
    const [stillBusy = null] = inFlight;
    patch({ busyId: stillBusy, ...(justStopped ? { phase: 'idle' as const, liveNotes: false, slug: null, meetingId: null, context: null } : {}) });
    if (justStopped) quiet = false;
  }
}

// True when the org now open is not the one a running recording belongs to (an org switch): the recording then ends and is saved.
export const recordingLeftItsOrg = (openSlug: string | undefined, snapshot: Pick<RecorderSnapshot, 'slug' | 'phase'>): boolean =>
  openSlug !== undefined && snapshot.slug !== null && snapshot.slug !== openSlug && snapshot.phase !== 'uploading' && snapshot.phase !== 'idle';

// Stops what runs and saves it, like the Stop button, and answers once the upload has finished (or failed: the copy stays on the
// device and the recorder screen offers it again). A sign-out or a switch to another org calls this first, so the microphone never
// runs on past the person's leaving. A start still waiting for the microphone is given up. Waits at most SAVE_WAIT_MS.
export async function stopAndSave(options: { quiet?: boolean; localOnly?: boolean } = {}): Promise<void> {
  if (state.phase === 'idle') return;
  if (options.quiet) quiet = true;
  if (options.localOnly) {
    localOnly = true;
    // Detach beforeunload immediately so bounded cross-tab reload is never blocked by an unload prompt (#13315).
    syncSideEffects();
  }
  if (state.phase === 'starting') abortStart = true;
  else if (state.phase === 'recording' || state.phase === 'paused') stop();
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      off();
      // Saved (or given up): the next recording speaks again. A save still running past the wait resets it when it ends.
      if (state.phase === 'idle') {
        quiet = false;
        localOnly = false;
      }
      resolve();
    };
    const timer = setTimeout(done, SAVE_WAIT_MS);
    const off = subscribeRecorder(() => {
      if (state.phase === 'idle') done();
    });
    if (state.phase === 'idle') done();
  });
}

// Used by tests to start from a clean controller.
export function resetRecorderForTests(): void {
  if (live) {
    live.recorder.onstop = null;
    live.recorder.onerror = null;
  }
  releaseDevices(live, true);
  live = null;
  createdMeetingId = null;
  linkedMeetingId = null;
  createdFor = '';
  stoppedOnRecordScreen = true;
  quiet = false;
  localOnly = false;
  abortStart = false;
  ownIds.clear();
  inFlight.clear();
  title = '';
  state = IDLE;
  syncSideEffects();
  notifyListeners();
}
