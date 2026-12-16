// SPDX-License-Identifier: AGPL-3.0-only
// One recording in the offscreen document: the meeting tab's sound mixed with the microphone (and the tab's picture only
// with the tick), written chunk by chunk to the device through the app recorder's chunk store, and uploaded on stop.
// The order and the cleanup are the app recorder's `prepareCapture` (devices, then the meeting with its consent, then the
// recorder), so a refused device leaves no meeting behind. Nothing here calls a model: AI off still records.
import {
  assembleRecording,
  beginRecording,
  createClock,
  createBrowserLiveRecorder,
  createIndexedDbChunkStore,
  prepareCapture,
  RECORDING_NOTICE,
  stopReasonForUpload,
  type RecordingStopReason,
  startLiveCapture,
  uploadAfterLive,
  type ChunkStore,
  type RecordingMeta,
} from '@ludy/meeting-recorder';
import { capturePlan } from './capture-plan.ts';
import { createClient, LudyError, type Client } from './api.ts';
import { consentBlocker, type BuiltInSummaryTemplate, type ConsentMethod, type MeetingLanguage, type MeetingVisibility } from './consent.ts';
import type { CaptureHeld } from './messages.ts';

// How often a running capture tells the server it is alive (ADR-0055 slice 1, #4123; the server ends one it has not heard from for 90 seconds). The same 30 seconds as CAPTURE_HEARTBEAT_SECONDS of the contract, which
// the extension does not import.
const HEARTBEAT_MS = 30_000;

export interface CaptureParams {
  address: string;
  token: string;
  orgId: string;
  uploads: 'presigned' | 'direct';
  title: string;
  consentMethod: ConsentMethod;
  consentAgreed: boolean;
  keepVideo: boolean;
  // Live notes (ADR-0052 L4a): a second, audio-only recorder sends pieces while recording; the final upload stays as it is.
  liveNotes: boolean;
  // Built-in Vietnamese minutes template code (#8979).
  summaryTemplate?: BuiltInSummaryTemplate;
  language?: MeetingLanguage;
  visibility?: MeetingVisibility;
  streamId: string;
  // The tab's address, when the browser gave it: the server reads which call it names (nothing of it is stored).
  joinUrl?: string;
  // Optional pre-tag links selected before recording (#8723).
  projectId?: string;
  partyId?: string;
}

export interface CaptureDeps {
  store: ChunkStore;
  client: (address: string, token: string) => Client;
  // The tab's stream for the constraints of the plan.
  getTabStream(constraints: object): Promise<MediaStream>;
  // The microphone, or null when the member did not allow it.
  getMicStream(): Promise<MediaStream | null>;
  now(): number;
}

export const browserDeps = (): CaptureDeps => ({
  store: createIndexedDbChunkStore(),
  client: (address, token) => createClient(address, token),
  getTabStream: (constraints) => navigator.mediaDevices.getUserMedia(constraints as MediaStreamConstraints),
  getMicStream: () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true } }).catch(() => null),
  now: () => Date.now(),
});

// 'consentPolicy': the org is strict and refused the method (A2, #3160).
// 'captureRunning': the server already has a capture of this call (CAPTURE_ALREADY_RUNNING), held by the kind of client in `held` since its time.
export type Failure = 'title' | 'consentMethod' | 'consentAgreed' | 'consentPolicy' | 'device' | 'store' | 'setup' | 'captureRunning' | 'linkTarget';

// What the refusal says of the capture that holds the call: a kind and a time, or null when it says something else.
export function heldOf(details: unknown): CaptureHeld | null {
  if (typeof details !== 'object' || details === null) return null;
  const { kind, since, own } = details as { kind?: unknown; since?: unknown; own?: unknown };
  return (kind === 'extension' || kind === 'app' || kind === 'desktop') && typeof since === 'string' && !Number.isNaN(new Date(since).getTime()) ? { kind, since, ...(own === true ? { own: true as const } : {}) } : null;
}

export interface Running {
  meetingId: string;
  startedAt: number;
  micMissing: boolean;
  elapsedMs(): number;
  isPaused?(): boolean;
  pause?(): Promise<{ paused: boolean; elapsedMs: number }> | { paused: boolean; elapsedMs: number };
  resume?(): Promise<{ paused: boolean; elapsedMs: number; resumedAt: number }> | { paused: boolean; elapsedMs: number; resumedAt: number };
  // Stops, saves the last chunk on the device and uploads; the copy is deleted only after the upload succeeded. `stopReason`
  // is given only for a stop the member did not ask for (A1, #3159): the server keeps the code on the meeting.
  stop(stopReason?: RecordingStopReason): Promise<{ uploaded: boolean; meetingId: string; message?: string }>;
  // Called once when the recording ends without the member's click: the meeting tab closed or its capture was taken away, the
  // recorder failed, or the device refused a chunk. The caller then stops with the reason, which uploads what was saved.
  onLost(listener: (reason: RecordingStopReason) => void): void;
}

function warnMarkStoppedFailure(err: unknown): void {
  const code =
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (typeof err.code === 'string' || typeof err.code === 'number')
      ? err.code
      : undefined;
  console.warn('[clipper] markStopped retry failed', {
    name: err instanceof Error ? err.name : typeof err,
    ...(code !== undefined ? { code } : {}),
  });
}

export async function startCapture(params: CaptureParams, deps: CaptureDeps = browserDeps()): Promise<{ ok: true; running: Running } | { ok: false; reason: Failure; held?: CaptureHeld }> {
  const blocker = consentBlocker({ title: params.title, consentMethod: params.consentMethod, consentAgreed: params.consentAgreed });
  if (blocker) return { ok: false, reason: blocker };
  const plan = capturePlan({ streamId: params.streamId, keepVideo: params.keepVideo, isTypeSupported: (t) => MediaRecorder.isTypeSupported(t) });
  const client = deps.client(params.address, params.token);
  const clock = createClock();
  const cleanups: Array<() => void> = [];
  let micMissing = false;
  let micTracks: Array<{ enabled?: boolean }> = [];
  let paused = false;
  // A1 (#3159): a recording that ends without the member's click is reported once, with a code.
  let stopRequested = false;
  let stopInFlight: Promise<{ uploaded: boolean; meetingId: string; message?: string }> | null = null;
  let warnMarkStoppedRetry = false;
  let lost: RecordingStopReason | null = null;
  const lostListeners: Array<(reason: RecordingStopReason) => void> = [];
  const fireLost = (reason: RecordingStopReason) => {
    if (stopRequested || stopInFlight !== null || lost !== null) return;
    lost = reason;
    for (const listener of lostListeners) listener(reason);
  };
  // The meeting made for this start, if one was: a capture that fails after it leaves a meeting nobody records into (#3196).
  let createdMeetingId: string | null = null;
  const prepared = await prepareCapture<MediaStream & { getTracks(): MediaStreamTrack[] }, MediaRecorder>({
    openStore: async () => void (await deps.store.list(params.orgId)),
    async getStream() {
      const tab = await deps.getTabStream(plan.tabConstraints);
      // The tab's own tracks end when the tab is closed or its capture is taken away; the mix below would keep recording silence.
      for (const track of tab.getTracks()) track.addEventListener?.('ended', () => fireLost('tab_closed'));
      const mic = await deps.getMicStream();
      micMissing = mic === null;
      micTracks = (mic?.getAudioTracks() ?? []) as Array<{ enabled?: boolean }>;
      // The tab goes quiet for the member when captured; it is played again through the mix's context.
      const context = new AudioContext();
      const mix = context.createMediaStreamDestination();
      if (tab.getAudioTracks().length > 0) {
        const source = context.createMediaStreamSource(tab);
        source.connect(mix);
        source.connect(context.destination);
      }
      if (mic) context.createMediaStreamSource(mic).connect(mix);
      cleanups.push(() => {
        for (const stream of [tab, mic]) for (const track of stream?.getTracks() ?? []) track.stop();
        void context.close();
      });
      // A video track exists only when the plan asked the tab for one.
      return new MediaStream([...mix.stream.getAudioTracks(), ...(plan.kind === 'video' ? tab.getVideoTracks() : [])]);
    },
    createMeeting: async () => {
      createdMeetingId = (
        await client.createMeeting({
          title: params.title,
          keepVideo: params.keepVideo,
          consentMethod: params.consentMethod,
          consentNoticeVersion: RECORDING_NOTICE.version,
          liveNotes: params.liveNotes,
          ...(params.summaryTemplate ? { summaryTemplate: params.summaryTemplate } : {}),
          ...(params.language ? { language: params.language } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
          ...(params.joinUrl ? { joinUrl: params.joinUrl } : {}),
          ...(params.projectId ? { projectId: params.projectId } : {}),
          ...(params.partyId ? { partyId: params.partyId } : {}),
        })
      ).meetingId;
      return createdMeetingId;
    },
    makeRecorder: (stream) => new MediaRecorder(stream, plan.mimeType ? { mimeType: plan.mimeType } : undefined),
    async begin(meetingId, recorder) {
      return beginRecording(
        deps.store,
        {
          id: crypto.randomUUID(),
          scope: params.orgId,
          meetingId,
          title: params.title.trim(),
          kind: plan.kind,
          mimeType: recorder.mimeType || plan.mimeType || (plan.kind === 'video' ? 'video/webm' : 'audio/webm'),
          startedAt: deps.now(),
        },
        {
          onMarkStoppedError: (err) => {
            if (warnMarkStoppedRetry) warnMarkStoppedFailure(err);
          },
        },
      );
    },
    wakeLock: async () => null,
    unmounted: () => false,
  });
  if (prepared.status !== 'ready') {
    for (const cleanup of cleanups) cleanup();
    // The meeting was made but the recorder never started: its recording ended (best effort, so the app's chip never waits for it).
    if (createdMeetingId !== null) await client.recordingStopped({ meetingId: createdMeetingId, reason: 'unknown', lengthSeconds: 0 }).catch(() => undefined);
    if (prepared.status === 'failed' && prepared.reason === 'setup' && prepared.error instanceof LudyError && prepared.error.code === 'CONSENT_METHOD_NOT_ALLOWED') return { ok: false, reason: 'consentPolicy' };
    // Another capture of this call exists (ADR-0055 slice 1, #4123): no meeting was made, and the person is told which kind of client holds it and since when.
    if (prepared.status === 'failed' && prepared.reason === 'setup' && prepared.error instanceof LudyError && prepared.error.code === 'CAPTURE_ALREADY_RUNNING') {
      const held = heldOf(prepared.error.details);
      return { ok: false, reason: 'captureRunning', ...(held ? { held } : {}) };
    }
    if (
      prepared.status === 'failed' &&
      prepared.reason === 'setup' &&
      prepared.error instanceof LudyError &&
      (prepared.error.code === 'LINK_TARGET_NOT_FOUND' || prepared.error.code === 'PROJECT_LINK_UNAVAILABLE')
    ) {
      return { ok: false, reason: 'linkTarget' };
    }
    return { ok: false, reason: prepared.status === 'aborted' ? 'setup' : prepared.reason };
  }
  const { recorder, writer, stream } = prepared;
  const startedAt = deps.now();
  clock.start(startedAt);
  const meetingId = writer.meta().meetingId;
  recorder.ondataavailable = (event) => void writer.addChunk(event.data, clock.elapsedMs(deps.now())).catch(() => fireLost('storage_full'));
  const stopped = new Promise<void>((resolve) =>
    recorder.addEventListener(
      'stop',
      () => {
        // A stop nobody asked for (the browser or the device ended it).
        fireLost('unknown');
        resolve();
      },
      { once: true },
    ),
  );
  recorder.addEventListener('error', () => fireLost('unknown'));
  try {
    recorder.start(5000);
  } catch {
    for (const track of stream.getTracks()) track.stop();
    for (const cleanup of cleanups) cleanup();
    void client.captureHeartbeat({ meetingId, end: true }).catch(() => undefined);
    await client.recordingStopped({ meetingId, reason: 'unknown', lengthSeconds: 0 }).catch(() => undefined);
    return { ok: false, reason: 'setup' };
  }
  // The capture tells the server it is alive; an answer of "not open" (another capture took the call over after a long silence) never stops this recording, and a failed beat is only missed.
  const heartbeat = setInterval(() => void client.captureHeartbeat({ meetingId }).catch(() => undefined), HEARTBEAT_MS);
  // Live notes: never fails the recording; null when not ticked or when the live recorder cannot start.
  const live = startLiveCapture({
    enabled: params.liveNotes,
    makeRecorder: () => createBrowserLiveRecorder(stream),
    send: (piece) => client.sendLiveChunk({ meetingId, ...piece }),
    now: () => deps.now(),
  });
  return {
    ok: true,
    running: {
      meetingId,
      startedAt,
      micMissing,
      elapsedMs: () => clock.elapsedMs(deps.now()),
      isPaused: () => paused,
      async pause() {
        if (stopRequested || stopInFlight !== null || recorder.state === 'inactive') {
          return { paused, elapsedMs: clock.elapsedMs(deps.now()) };
        }
        if (!paused) {
          const nowTs = deps.now();
          paused = true;
          clock.pause(nowTs);
          for (const track of micTracks) {
            if ('enabled' in track) track.enabled = false;
          }
          if (recorder.state === 'recording' && typeof recorder.pause === 'function') {
            recorder.pause();
          }
          live?.pause();
          await writer.touch(clock.elapsedMs(nowTs)).catch(() => undefined);
        }
        return { paused: true, elapsedMs: clock.elapsedMs(deps.now()) };
      },
      async resume() {
        if (stopRequested || stopInFlight !== null || recorder.state === 'inactive') {
          const at = deps.now();
          return { paused: false, elapsedMs: clock.elapsedMs(at), resumedAt: at };
        }
        const resumedAt = deps.now();
        if (paused) {
          paused = false;
          for (const track of micTracks) {
            if ('enabled' in track) track.enabled = true;
          }
          if (recorder.state === 'paused' && typeof recorder.resume === 'function') {
            recorder.resume();
          }
          live?.resume();
          clock.resume(resumedAt);
        }
        return { paused: false, elapsedMs: clock.elapsedMs(resumedAt), resumedAt };
      },
      onLost(listener) {
        if (lost !== null) listener(lost);
        else lostListeners.push(listener);
      },
      async stop(stopReason) {
        if (stopInFlight) return stopInFlight;
        const task = (async () => {
          // Persist stopReason before releasing devices if still active so pre-stop IDB errors stay retryable without losing heartbeats or device guards (#4725).
          if (recorder.state !== 'inactive') {
            await writer.markStopped(stopReason ?? 'user');
          } else {
            warnMarkStoppedRetry = true;
            try {
              await writer.markStopped(stopReason ?? 'user').catch(warnMarkStoppedFailure);
            } finally {
              warnMarkStoppedRetry = false;
            }
          }
          stopRequested = true;
          paused = false;
          try {
            // The capture is over now, not 90 seconds from now, so a new recording of the call is not refused by this one. Sent and not waited for: a stalled network must never hold up the stop or the upload.
            clearInterval(heartbeat);
            void client.captureHeartbeat({ meetingId, end: true }).catch(() => undefined);
            clock.pause(deps.now());
            // The live recorder stops first and its last piece is taken before the devices are released; always release tracks even if halt/stopped rejects (#4725).
            try {
              await live?.halt().catch(() => undefined);
              if (recorder.state !== 'inactive') {
                try {
                  recorder.stop();
                } catch {
                  // Already stopped or inactive.
                }
              }
              await stopped.catch(() => undefined);
            } finally {
              for (const track of stream.getTracks()) {
                try {
                  track.stop();
                } catch {
                  // Ignore track teardown errors after stopping.
                }
              }
              for (const cleanup of cleanups) {
                try {
                  cleanup();
                } catch {
                  // Ignore device cleanup errors after stopping.
                }
              }
            }
            // Once devices have stopped, stop() must never throw and strand offscreen `current` on bookkeeping errors (#4725).
            await writer.touch(clock.elapsedMs(deps.now())).catch(() => undefined);
            // The live pieces are refused once the final recording is stored, so they finish (or give up) first.
            const uploaded = await uploadAfterLive(live, () => uploadSaved(deps, client, params.uploads, writer.meta())).catch(
              (err) => ({ ok: false as const, message: err instanceof Error ? err.message : 'Không tải lên được' }),
            );
            return { uploaded: uploaded.ok, meetingId, ...(uploaded.ok ? {} : { message: uploaded.message }) };
          } catch (err) {
            return { uploaded: false, meetingId, message: err instanceof Error ? err.message : 'Không tải lên được' };
          }
        })();
        stopInFlight = task;
        try {
          return await task;
        } catch (error) {
          stopInFlight = null;
          throw error;
        }
      },
    },
  };
}

// The reason code goes with the upload only when the recording did not end by the member's click.
const stopReasonOf = (meta: RecordingMeta): { stopReason?: RecordingStopReason } => {
  const stopReason = stopReasonForUpload(meta);
  return stopReason ? { stopReason } : {};
};

// The recording ended and no media reached the server: tell it, best effort, so the app's recording chip lets go at once (#3196). A stop the member asked
// for carries no code; any other carries its code ('unknown' when nobody saw it end). Never throws: the server ignores it when a recording exists.
export async function reportEnded(client: Client, meta: RecordingMeta): Promise<void> {
  const reason = stopReasonForUpload(meta);
  // The server takes at most a day (a longer one would be refused and the report lost).
  const lengthSeconds = Math.min(24 * 3600, Math.max(0, Math.round(meta.elapsedMs / 1000)));
  await client.recordingStopped({ meetingId: meta.meetingId, ...(reason ? { reason } : {}), lengthSeconds }).catch(() => undefined);
}

// The saved recording to the meeting; the device copy goes only after the server has it.
export async function uploadSaved(deps: Pick<CaptureDeps, 'store'>, client: Client, uploads: 'presigned' | 'direct', meta: RecordingMeta): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const recording = await assembleRecording(deps.store, meta);
    if (!recording) {
      await deps.store.remove(meta.id);
      await reportEnded(client, meta);
      return { ok: false, message: 'Không có âm thanh nào được lưu' };
    }
    await client.uploadMedia({ meetingId: meta.meetingId, kind: meta.kind, file: recording.file, lengthSeconds: recording.lengthSeconds, uploads, ...stopReasonOf(meta) });
    await deps.store.remove(meta.id);
    return { ok: true };
  } catch (error) {
    // The copy stays on the device for a retry, but the recording itself is over.
    await reportEnded(client, meta);
    return { ok: false, message: error instanceof Error ? error.message : 'Không tải lên được' };
  }
}
