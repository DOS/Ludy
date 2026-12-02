// SPDX-License-Identifier: AGPL-3.0-only
// Platform port for mobile in-person meeting audio recording with background / lock-screen control configuration and graceful fallback (issue #4889, Slice 3b).

import { isSafeLocalReceiptUri } from './media.ts';

export type AudioPermissionResult = 'granted' | 'denied' | 'unavailable';

export interface StartAudioRecordingOptions {
  enableBackgroundRecording: boolean;
  lockScreenTitle?: string;
  lockScreenSubtitle?: string;
}

export type StartAudioRecordingResult =
  | { ok: true }
  | { ok: false; reason: 'unavailable' | 'permission-denied' | 'busy' | 'error' };

export interface RecordedMeetingAudio {
  uri: string | null;
  bytes?: Uint8Array | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  durationMs: number;
}

export type StopAudioRecordingResult =
  | { ok: true; asset: RecordedMeetingAudio }
  | { ok: false; reason: 'not-recording' | 'empty' | 'unavailable' | 'error' };

export interface AudioRecorderStatus {
  state: 'idle' | 'recording' | 'paused' | 'unavailable';
  durationMs: number;
  canPause: boolean;
  backgroundEnabled: boolean;
}

export interface LocalAudioFileEntry {
  uri: string;
  // When the file last changed, or null when the platform does not say (such a file is never judged by age).
  modifiedMs: number | null;
}

export interface LocalAudioFilePort {
  getSizeBytes?(uri: string): Promise<number | null>;
  deleteFile?(uri: string): Promise<void>;
  // The recordings the recorder left in its own folder, and nothing outside it: the sweep of files no queue entry names (#5867).
  listFiles?(): Promise<LocalAudioFileEntry[]>;
}

export interface AudioRecorderPort {
  checkAvailability(): Promise<boolean>;
  requestPermission(): Promise<AudioPermissionResult>;
  start(options: StartAudioRecordingOptions): Promise<StartAudioRecordingResult>;
  pause(): Promise<{ ok: boolean }>;
  resume(): Promise<{ ok: boolean }>;
  stop(): Promise<StopAudioRecordingResult>;
  getStatus(): Promise<AudioRecorderStatus>;
  deleteLocalFile(uri: string): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Minimal structural interface matching Expo's `expo-audio` module so TypeScript compiles cleanly
 * without linking native `expo-audio` in `package.json` or breaking unit tests.
 */
export interface ExpoAudioRecorderInstance {
  uri?: string | null;
  isRecording?: boolean;
  prepareToRecordAsync(options?: unknown): Promise<void>;
  record(): void;
  pause(): void;
  stop(): Promise<void>;
  getStatus?(): { isRecording?: boolean; durationMillis?: number; url?: string | null };
  setActiveForLockScreen?(
    active: boolean,
    metadata?: { title?: string; artist?: string },
    options?: { showSeekForward?: boolean; showSeekBackward?: boolean },
  ): void;
  remove?(): void;
}

export interface ExpoAudioModuleLike {
  requestRecordingPermissionsAsync(): Promise<{ granted: boolean }>;
  setAudioModeAsync?(mode: {
    allowsRecording?: boolean;
    playsInSilentMode?: boolean;
    shouldPlayInBackground?: boolean;
    interruptionMode?: string;
    shouldRouteThroughEarpiece?: boolean;
  }): Promise<void>;
  AudioRecorder?: new (options: unknown) => ExpoAudioRecorderInstance;
  createAudioRecorder?(options: unknown): ExpoAudioRecorderInstance;
  RecordingPresets?: {
    HIGH_QUALITY?: unknown;
  };
}

export type ExpoAudioLoader = () => Promise<ExpoAudioModuleLike | null>;

const DEFAULT_RECORDING_OPTIONS = {
  extension: '.m4a',
  sampleRate: 44100,
  numberOfChannels: 1,
  bitRate: 128000,
  android: {
    extension: '.m4a',
    outputFormat: 'mpeg4',
    audioEncoder: 'aac',
  },
  ios: {
    extension: '.m4a',
    outputFormat: 'aac ',
    audioQuality: 96,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
};

function defaultExpoAudioLoader(): Promise<ExpoAudioModuleLike | null> {
  const pkgName: string = 'expo-audio';
  return import(pkgName)
    .then((mod) => {
      if (!mod || typeof mod !== 'object') return null;
      const candidate = mod as Partial<ExpoAudioModuleLike>;
      if (typeof candidate.requestRecordingPermissionsAsync !== 'function') return null;
      if (typeof candidate.AudioRecorder !== 'function' && typeof candidate.createAudioRecorder !== 'function') {
        return null;
      }
      return candidate as ExpoAudioModuleLike;
    })
    .catch(() => null);
}

/**
 * Probes local audio size via optional `LocalAudioFilePort` first, falling back to `HEAD` `content-length`
 * without buffering up to 300 MiB into JS memory.
 */
async function measureUriBytes(
  uri: string,
  filePort?: LocalAudioFilePort,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): Promise<number> {
  if (!isSafeLocalReceiptUri(uri)) return 0;
  if (filePort?.getSizeBytes) {
    try {
      const size = await filePort.getSizeBytes(uri);
      if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
        return Math.trunc(size);
      }
    } catch {
      // Fall back to HEAD content-length below.
    }
  }
  try {
    const response = await fetchFn(uri, { method: 'HEAD' });
    if (!response.ok) return 0;
    const contentLength = response.headers.get('content-length');
    if (contentLength && /^\d+$/.test(contentLength.trim())) {
      const parsed = Number(contentLength.trim());
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return 0;
  } catch {
    return 0;
  }
}

export function createAudioRecorderPort(options?: {
  loadModule?: ExpoAudioLoader;
  filePort?: LocalAudioFilePort;
  fetchFn?: typeof fetch;
  now?: () => number;
  probeSizeBytes?: (uri: string) => Promise<number>;
}): AudioRecorderPort {
  const loadModule = options?.loadModule ?? defaultExpoAudioLoader;
  const filePort = options?.filePort;
  const nowFn = options?.now ?? (() => Date.now());
  const probeSize = options?.probeSizeBytes ?? ((uri: string) => measureUriBytes(uri, filePort, options?.fetchFn));

  let cachedModule: ExpoAudioModuleLike | null | undefined;
  let activeRecorder: ExpoAudioRecorderInstance | null = null;
  let currentState: 'idle' | 'recording' | 'paused' = 'idle';
  let backgroundEnabled = false;
  let startedAtMs: number | null = null;
  let accumulatedMs = 0;
  let startInFlight = false;
  let disposeEpoch = 0;

  async function resolveModule(): Promise<ExpoAudioModuleLike | null> {
    if (cachedModule !== undefined) return cachedModule;
    cachedModule = await loadModule().catch(() => null);
    return cachedModule;
  }

  function currentDurationMs(): number {
    const recorderStatus = activeRecorder?.getStatus?.();
    if (typeof recorderStatus?.durationMillis === 'number' && Number.isFinite(recorderStatus.durationMillis)) {
      return Math.max(0, Math.round(recorderStatus.durationMillis));
    }
    if (currentState === 'recording' && startedAtMs !== null) {
      return Math.max(0, accumulatedMs + (nowFn() - startedAtMs));
    }
    return Math.max(0, accumulatedMs);
  }

  function resetTrackers(): void {
    activeRecorder = null;
    currentState = 'idle';
    backgroundEnabled = false;
    startedAtMs = null;
    accumulatedMs = 0;
  }

  async function deleteSafeLocalFile(uri: string | null | undefined): Promise<void> {
    if (!uri || !isSafeLocalReceiptUri(uri)) return;
    if (filePort?.deleteFile) {
      await filePort.deleteFile(uri).catch(() => undefined);
    }
  }

  async function cleanupAbortedRecorder(
    recorder: ExpoAudioRecorderInstance | null,
    mod: ExpoAudioModuleLike | null,
  ): Promise<void> {
    if (recorder) {
      try {
        if (typeof recorder.setActiveForLockScreen === 'function') {
          recorder.setActiveForLockScreen(false);
        }
        await recorder.stop().catch(() => undefined);
        const uri = (recorder.uri ?? recorder.getStatus?.()?.url ?? '').trim() || null;
        recorder.remove?.();
        await deleteSafeLocalFile(uri);
      } catch {
        // Best-effort cleanup.
      }
    }
    if (mod && typeof mod.setAudioModeAsync === 'function') {
      await mod
        .setAudioModeAsync({
          allowsRecording: false,
          shouldPlayInBackground: false,
        })
        .catch(() => undefined);
    }
  }

  return {
    async checkAvailability() {
      const mod = await resolveModule();
      return mod !== null;
    },

    async requestPermission() {
      const mod = await resolveModule();
      if (!mod) return 'unavailable';
      try {
        const res = await mod.requestRecordingPermissionsAsync();
        return res.granted ? 'granted' : 'denied';
      } catch {
        return 'unavailable';
      }
    },

    async start(startOptions) {
      if (startInFlight || currentState !== 'idle' || activeRecorder !== null) {
        return { ok: false, reason: 'busy' };
      }

      startInFlight = true;
      const myDisposeEpoch = disposeEpoch;
      let createdRecorder: ExpoAudioRecorderInstance | null = null;
      let mod: ExpoAudioModuleLike | null = null;

      try {
        mod = await resolveModule();
        if (disposeEpoch !== myDisposeEpoch) return { ok: false, reason: 'error' };
        if (!mod) return { ok: false, reason: 'unavailable' };

        const perm = await mod.requestRecordingPermissionsAsync();
        if (disposeEpoch !== myDisposeEpoch) return { ok: false, reason: 'error' };
        if (!perm.granted) {
          return { ok: false, reason: 'permission-denied' };
        }

        if (typeof mod.setAudioModeAsync === 'function') {
          await mod.setAudioModeAsync({
            allowsRecording: true,
            playsInSilentMode: true,
            shouldPlayInBackground: startOptions.enableBackgroundRecording,
            interruptionMode: 'doNotMix',
            shouldRouteThroughEarpiece: false,
          });
          if (disposeEpoch !== myDisposeEpoch) {
            await cleanupAbortedRecorder(null, mod);
            return { ok: false, reason: 'error' };
          }
        }

        const preset = mod.RecordingPresets?.HIGH_QUALITY ?? DEFAULT_RECORDING_OPTIONS;
        createdRecorder =
          typeof mod.createAudioRecorder === 'function'
            ? mod.createAudioRecorder(preset)
            : typeof mod.AudioRecorder === 'function'
              ? new mod.AudioRecorder(preset)
              : null;

        if (!createdRecorder) return { ok: false, reason: 'unavailable' };

        await createdRecorder.prepareToRecordAsync(preset);
        if (disposeEpoch !== myDisposeEpoch) {
          await cleanupAbortedRecorder(createdRecorder, mod);
          return { ok: false, reason: 'error' };
        }

        createdRecorder.record();

        if (startOptions.enableBackgroundRecording && typeof createdRecorder.setActiveForLockScreen === 'function') {
          createdRecorder.setActiveForLockScreen(
            true,
            {
              ...(startOptions.lockScreenTitle ? { title: startOptions.lockScreenTitle } : {}),
              ...(startOptions.lockScreenSubtitle ? { artist: startOptions.lockScreenSubtitle } : {}),
            },
            { showSeekForward: false, showSeekBackward: false },
          );
        }

        activeRecorder = createdRecorder;
        currentState = 'recording';
        backgroundEnabled = startOptions.enableBackgroundRecording;
        startedAtMs = nowFn();
        accumulatedMs = 0;
        return { ok: true };
      } catch {
        await cleanupAbortedRecorder(createdRecorder, mod);
        resetTrackers();
        return { ok: false, reason: 'error' };
      } finally {
        startInFlight = false;
      }
    },

    async pause() {
      if (!activeRecorder || currentState !== 'recording') return { ok: false };
      try {
        activeRecorder.pause();
        if (startedAtMs !== null) {
          accumulatedMs += Math.max(0, nowFn() - startedAtMs);
        }
        startedAtMs = null;
        currentState = 'paused';
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },

    async resume() {
      if (!activeRecorder || currentState !== 'paused') return { ok: false };
      try {
        activeRecorder.record();
        startedAtMs = nowFn();
        currentState = 'recording';
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },

    async stop() {
      const mod = await resolveModule();
      if (!mod) return { ok: false, reason: 'unavailable' };
      if (!activeRecorder || currentState === 'idle') {
        return { ok: false, reason: 'not-recording' };
      }

      const recorder = activeRecorder;
      const durationMs = currentDurationMs();

      try {
        if (typeof recorder.setActiveForLockScreen === 'function') {
          recorder.setActiveForLockScreen(false);
        }
        await recorder.stop();
        const statusUri = recorder.getStatus?.()?.url ?? null;
        const uri = (recorder.uri ?? statusUri ?? '').trim() || null;

        if (typeof mod.setAudioModeAsync === 'function') {
          await mod
            .setAudioModeAsync({
              allowsRecording: false,
              shouldPlayInBackground: false,
            })
            .catch(() => undefined);
        }

        recorder.remove?.();
        resetTrackers();

        if (!uri) {
          return { ok: false, reason: 'empty' };
        }

        const sizeBytes = await probeSize(uri);
        if (sizeBytes <= 0) {
          await deleteSafeLocalFile(uri);
          return { ok: false, reason: 'empty' };
        }

        return {
          ok: true,
          asset: {
            uri,
            filename: 'meeting-recording.m4a',
            mimeType: 'audio/mp4',
            sizeBytes,
            durationMs,
          },
        };
      } catch {
        const uri = (recorder.uri ?? recorder.getStatus?.()?.url ?? '').trim() || null;
        recorder.remove?.();
        resetTrackers();
        await deleteSafeLocalFile(uri);
        return { ok: false, reason: 'error' };
      }
    },

    async getStatus() {
      const mod = await resolveModule();
      if (!mod) {
        return { state: 'unavailable', durationMs: 0, canPause: false, backgroundEnabled: false };
      }
      return {
        state: currentState,
        durationMs: currentState === 'idle' ? 0 : currentDurationMs(),
        canPause: currentState !== 'idle',
        backgroundEnabled,
      };
    },

    async deleteLocalFile(uri) {
      await deleteSafeLocalFile(uri);
    },

    async dispose() {
      disposeEpoch += 1;
      const recorder = activeRecorder;
      const mod = cachedModule ?? null;
      resetTrackers();
      await cleanupAbortedRecorder(recorder, mod);
    },
  };
}

// The phone's file port. There is none yet: deleting, sizing and listing a file need expo-file-system, which is not a dependency (#5869). Everything that deletes audio
// goes through this one value, so the day an adapter is assigned here, the deletes and the sweep start working together.
export const deviceAudioFilePort: LocalAudioFilePort | undefined = undefined;

export const deviceAudioRecorder: AudioRecorderPort = createAudioRecorderPort(
  deviceAudioFilePort ? { filePort: deviceAudioFilePort } : undefined,
);
